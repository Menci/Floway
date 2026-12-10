import { measureOpenAIAudioTranscriptionUsage } from './lib/usage.ts';
import { encodeOpenAIAudioTranscriptionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAIAudioTranscriptionsHttpStage } from './stages/parse-http.ts';
import { isOpenAIErrorPayload } from '../../../shared/openai-errors.ts';
import type { UsageMeasurement } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  localApiError,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  requestOnlyUsageEntry,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
  type UsageEntry,
} from '../../common/index.ts';
import {
  compile,
  compose,
  getHeader,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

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

export const createOpenAIAudioTranscriptionsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = compose({
    name: 'gateway:openai-audio-transcriptions:core',
    spaces: [gatewayBodySpace, modelRoutedSpace, gatewayCandidatesSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'transcription',
        supports: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      runFailoverStage,
      createRecordMeteringStage('openaiAudioTranscriptions', {
        operation: 'audio_transcription',
        isInBandError: item => isOpenAIErrorPayload(item.event),
        usage: {
          extractFromError: (error, ctx) => (
            error.kind === 'transport' && ctx.head !== null && ctx.head.status >= 200 && ctx.head.status < 300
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
      createDispatchUpstreamStage('openaiAudioTranscriptions').to(
        buildUpstreamTargetsForOp(plugins, 'openaiAudioTranscriptions'),
      ),
    ],
  });

  return compile(compose({
    name: 'gateway:openai-audio-transcriptions:http',
    spaces: [inboundHttpSpace, outboundHttpHeadSpace, modelRoutedSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIAudioTranscriptionsHttpStage,
      encodeOpenAIAudioTranscriptionsHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
