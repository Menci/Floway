import { createEncodeOpenAIAudioTranscriptionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAIAudioTranscriptionsHttpStage } from './stages/parse-http.ts';
import {
  measureOpenAIAudioTranscriptionUsage,
  openaiAudioTranscriptionUsageMeasurement,
} from './usage.ts';
import { isOpenAIErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../shared/sse.ts';
import type { UsageMeasurement } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  requestOnlyUsageEntry,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
  type UsageEntry,
} from '../../common/index.ts';
import {
  compile,
  getHeader,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { measureOpenAIAudioTranscriptionUsage, openaiAudioTranscriptionUsageMeasurement };

const SOURCE_API = '/audio/transcriptions';

const usageEntryFromMeasurement = (
  identity: UsageEntry['identity'],
  measurement: UsageMeasurement,
): UsageEntry => ({
  identity,
  quantities: measurement.quantities,
  pricingFacts: measurement.pricingFacts,
  dumpTokenUsage: measurement.dumpTokenUsage,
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
        kind: 'transcription',
        supports: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      createRunFailoverStage('openaiAudioTranscriptions'),
      createRecordMeteringStage('openaiAudioTranscriptions', {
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
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiAudioTranscriptions')),
    ],
  });

  return compile(gatewayHttpSpaces.openaiAudioTranscriptions.compose('gateway:openai-audio-transcriptions:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIAudioTranscriptionsHttpStage,
      createEncodeOpenAIAudioTranscriptionsHttpStage(keepAliveIntervalMs),
      createEnterCoreStage('openaiAudioTranscriptions').to({ core }),
    ],
  }));
};
