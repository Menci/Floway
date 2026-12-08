import {
  measureOpenAIAudioTranscriptionUsage,
  openaiAudioTranscriptionUsageMeasurement,
} from './usage.ts';
import { isOpenAIErrorPayload, openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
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
  openaiApiErrorBytes,
  renderUpstreamErrorResponse,
  requestOnlyUsageEntry,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseByteStream,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
  type UsageEntry,
} from '../../common/index.ts';
import {
  compile,
  getHeader,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonMediaType,
  isMultipartFormDataMediaType,
  sseCommentFrame,
  sseFrame,
} from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import {
  toInternalDebugError,
  type OpenAIAudioTranscriptionFormEntry,
  type UploadedFile,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

export { measureOpenAIAudioTranscriptionUsage, openaiAudioTranscriptionUsageMeasurement };

const SOURCE_API = '/audio/transcriptions';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const toArrayBufferBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

const KEEP_ALIVE_BYTES = textEncoder.encode(serializeSseFrame(sseCommentFrame('keepalive')));

const usageEntryFromMeasurement = (
  identity: UsageEntry['identity'],
  measurement: UsageMeasurement,
): UsageEntry => ({
  identity,
  quantities: measurement.quantities,
  pricingFacts: measurement.pricingFacts,
  dumpTokenUsage: measurement.dumpTokenUsage,
});

// Parses multipart uploads into ordered byte-valued UploadedFile entries at
// ingress so no File or Blob objects are carried across pipeline requests.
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
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']] as [string, string][],
        'http.body': openaiApiErrorBytes(message, 'api_error'),
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
    if (!isMultipartFormDataMediaType(contentType)) {
      return invalid('OpenAI Audio Transcriptions request body must use multipart/form-data.');
    }

    let form: FormData;
    try {
      form = await new Response(toArrayBufferBytes(rawBody ?? new Uint8Array(0)), {
        headers: { 'content-type': contentType },
      }).formData();
    } catch {
      return invalid('OpenAI Audio Transcriptions request body must be valid multipart/form-data.');
    }

    const model = form.get('model');
    if (typeof model !== 'string' || model.length === 0) {
      return invalid('OpenAI Audio Transcriptions request body must include a model field.');
    }

    const files = form.getAll('file');
    if (files.length === 0 || files.some(file => !(file instanceof File))) {
      return invalid('OpenAI Audio Transcriptions request body must include a file upload.');
    }

    const entries: OpenAIAudioTranscriptionFormEntry[] = [];
    for (const [name, value] of form.entries()) {
      entries.push({
        name,
        value: value instanceof File ? await fileToUploadedFile(value) : value,
      });
    }

    if (form.get('stream') === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: model,
      payload: { entries },
    });
  },
});

const createEncodeOpenAIAudioTranscriptionsHttpStage = (keepAliveIntervalMs: number) =>
  gatewayHttpSpaces.openaiAudioTranscriptions.stage.step({
    name: 'openaiAudioTranscriptions:encode-http',
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      consumes: ['http', 'outcome'],
      provides: {
        'http.status': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { http, outcome, ...rest } = res;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind === 'result') {
        return {
          ...rest,
          'http.status': http?.status ?? 200,
          'http.headers': filterResponseHeaders(http?.headers ?? []),
          'http.body': outcome.value,
        };
      }

      const encodeFailure = (error: unknown, producer: { readonly services: GatewayServices }): readonly Uint8Array[] => {
        const payload = openaiInternalErrorPayload(toInternalDebugError(error));
        producer.services.dump?.frame(eventFrame(payload));
        return [textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(payload))))];
      };

      const byteStream = wrapSseByteStream(scope, outcome.stream, () => ({
        keepAliveBytes: KEEP_ALIVE_BYTES,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Transcriptions SSE',
        onEvent: ({ frame, event }, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAIErrorPayload(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          return [textEncoder.encode(serializeSseFrame(frame))];
        },
        onStreamError: (error, producer) => encodeFailure(error, producer),
        onPanic: (panic, producer) => encodeFailure(panic, producer),
      }));

      return {
        ...rest,
        'http.status': 200,
        'http.headers': sseResponseHeaders(http),
        'http.body': byteStream,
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
            ctx.http !== null && ctx.http.status >= 200 && ctx.http.status < 300
              ? [requestOnlyUsageEntry(ctx.identity)]
              : []
          ),
          extractFromResult: (bytes, ctx) => {
            const contentType = ctx.http === null ? undefined : getHeader(ctx.http.headers, 'content-type');
            if (!isJsonMediaType(contentType)) {
              return [requestOnlyUsageEntry(ctx.identity)];
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(textDecoder.decode(bytes)) as unknown;
            } catch (error) {
              console.warn(
                `audio-transcription: failed to parse 2xx upstream body for ${SOURCE_API}; usage row will be request-only`,
                error instanceof Error ? error.message : String(error),
              );
              return [requestOnlyUsageEntry(ctx.identity)];
            }
            return [usageEntryFromMeasurement(ctx.identity, measureOpenAIAudioTranscriptionUsage(parsed, SOURCE_API))];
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
