import {
  measureOpenAIAudioTranscriptionUsage,
  openaiAudioTranscriptionUsageMeasurement,
} from './usage.ts';
import { isOpenAIErrorPayload, openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import type { UsageMeasurement } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  createMeteringStage,
  createResolveCandidatesStage,
  filterResponseHeaders,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  openaiApiErrorPayload,
  renderUpstreamErrorResponse,
  requestOnlyUsageEntry,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseStream,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
  type UsageEntry,
} from '../../common/index.ts';
import {
  compile,
  getHeader,
  isStream,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonMediaType,
  isMultipartFormDataMediaType,
  sseCommentFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import {
  sseHttpBody,
  toInternalDebugError,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

export { measureOpenAIAudioTranscriptionUsage, openaiAudioTranscriptionUsageMeasurement };

const SOURCE_API = '/audio/transcriptions';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

const usageEntryFromMeasurement = (
  identity: UsageEntry['identity'],
  measurement: UsageMeasurement,
): UsageEntry => ({
  identity,
  quantities: measurement.quantities,
  pricingFacts: measurement.pricingFacts,
  dumpTokenUsage: measurement.dumpTokenUsage,
});

// Validates multipart parts parsed by the HTTP host so downstream stages
// receive ordered byte-valued UploadedFile entries with a non-empty model and file upload.
const parseOpenAIAudioTranscriptionsHttpStage = gatewayHttpSpaces.openaiAudioTranscriptions.stage.step({
  name: 'openaiAudioTranscriptions:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': body, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
    if (!isMultipartFormDataMediaType(contentType)) {
      return invalid('OpenAI Audio Transcriptions request body must use multipart/form-data.');
    }

    if (body.kind !== 'multipart') {
      return invalid('OpenAI Audio Transcriptions request body must be valid multipart/form-data.');
    }

    const modelPart = body.parts.find(part => part.name === 'model');
    if (modelPart === undefined || typeof modelPart.value !== 'string' || modelPart.value.length === 0) {
      return invalid('OpenAI Audio Transcriptions request body must include a model field.');
    }

    const fileParts = body.parts.filter(part => part.name === 'file');
    if (fileParts.length === 0 || fileParts.some(part => typeof part.value === 'string')) {
      return invalid('OpenAI Audio Transcriptions request body must include a file upload.');
    }

    const streamPart = body.parts.find(part => part.name === 'stream');
    if (streamPart?.value === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: modelPart.value,
      payload: { entries: body.parts },
    });
  },
});

const createEncodeOpenAIAudioTranscriptionsHttpStage = (keepAliveIntervalMs: number) =>
  gatewayHttpSpaces.openaiAudioTranscriptions.stage.step({
    name: 'openaiAudioTranscriptions:encode-http',
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'upstream.head': upstreamHead, response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!isStream(response.value)) {
        return {
          ...rest,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: filterResponseHeaders(upstreamHead?.headers ?? []),
          },
          'http.body': response.value,
        };
      }

      const encodeFailure = (
        error: unknown,
        producer: { readonly services: GatewayServices },
      ): readonly SseWritableFrame[] => {
        const payload = openaiInternalErrorPayload(toInternalDebugError(error));
        producer.services.dump?.frame(eventFrame(payload));
        return [sseFrame(JSON.stringify(payload))];
      };

      const sseStream = wrapSseStream(scope, response.value, () => ({
        keepAliveFrame: KEEP_ALIVE_FRAME,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
        onEvent: ({ frame, event }, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAIErrorPayload(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          return [frame];
        },
        onStreamError: (error, producer) => encodeFailure(error, producer),
        onPanic: (panic, producer) => encodeFailure(panic, producer),
      }));

      return {
        ...rest,
        'http.head': {
          status: 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'http.body': sseHttpBody(sseStream),
      };
    },
  });

export interface CreateOpenAIAudioTranscriptionsEntryOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createOpenAIAudioTranscriptionsEntry = (
  plugins: readonly UpstreamPlugin[],
  options: CreateOpenAIAudioTranscriptionsEntryOptions = {},
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  const core = gatewayCoreSpaces.openaiAudioTranscriptions.compose('gateway:openai-audio-transcriptions:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiAudioTranscriptions', {
        name: 'openaiAudioTranscriptions:resolve-candidates',
        kind: 'transcription',
        supports: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      createFailoverStage('openaiAudioTranscriptions', { name: 'openaiAudioTranscriptions:failover' }),
      createMeteringStage('openaiAudioTranscriptions', {
        name: 'openaiAudioTranscriptions:metering',
        operation: 'audio_transcription',
        isInBandError: item => isOpenAIErrorPayload(item.event),
        usage: {
          extractFromError: (_error, ctx) => (
            ctx.head !== null && ctx.head.status >= 200 && ctx.head.status < 300
              ? [requestOnlyUsageEntry(ctx.identity)]
              : []
          ),
          extractFromResult: (body, ctx) => {
            const contentType = ctx.head === null ? undefined : getHeader(ctx.head.headers, 'content-type');
            if (!isJsonMediaType(contentType)) {
              return [requestOnlyUsageEntry(ctx.identity)];
            }
            if (body.kind !== 'json') {
              console.warn(
                `audio-transcription: failed to parse 2xx upstream body for ${SOURCE_API}; usage row will be request-only`,
                `expected JSON body, received ${body.kind}`,
              );
              return [requestOnlyUsageEntry(ctx.identity)];
            }
            return [usageEntryFromMeasurement(ctx.identity, measureOpenAIAudioTranscriptionUsage(body.value, SOURCE_API))];
          },
          createStreamAccumulator: ctx => {
            let measurement: UsageMeasurement | null = null;
            return {
              observe: item => {
                if (isOpenAIAudioTranscriptionDoneEvent(item.event)) {
                  measurement = measureOpenAIAudioTranscriptionUsage(item.event, SOURCE_API);
                }
              },
              finish: ({ completedNormally, aborted, panicked }) => {
                if (measurement !== null) {
                  return [usageEntryFromMeasurement(ctx.identity, measurement)];
                }
                if (completedNormally || (!aborted && !panicked)) {
                  return [requestOnlyUsageEntry(ctx.identity)];
                }
                return [];
              },
            };
          },
        },
      }),
      createDispatchUpstreamStage('openaiAudioTranscriptions', {
        name: 'openaiAudioTranscriptions:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiAudioTranscriptions')),
    ],
  });

  return compile(gatewayHttpSpaces.openaiAudioTranscriptions.compose('gateway:openai-audio-transcriptions', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIAudioTranscriptionsHttpStage,
      createEncodeOpenAIAudioTranscriptionsHttpStage(keepAliveIntervalMs),
      createEnterHttpCoreStage('openaiAudioTranscriptions').to({ core }),
    ],
  }));
};
