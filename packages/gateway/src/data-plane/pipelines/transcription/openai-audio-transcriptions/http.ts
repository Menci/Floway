import { openaiAudioTranscriptionsUsageOptions } from './lib/usage.ts';
import { parseOpenAIAudioTranscriptions } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { isOpenAIErrorPayload, localHttpHead, openaiErrorPayload } from '../../common/lib/errors.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import { createOpenAISseWireEncoder } from '../../common/lib/streaming.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createEncodeSseStage } from '../../common/stages/encode-sse.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiAudioTranscriptions'>();

export const createOpenAIAudioTranscriptionsHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const targets = operationTargetsFor(plugins, 'openaiAudioTranscriptions');
  const entry = {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    usage: optional<Deferred<UsageObservation>>(),
    candidate: optional<SelectedCandidate>(),
  };
  const stages = [
    parseOpenAIAudioTranscriptions,
    createEncodeSseStage<'openaiAudioTranscriptions'>({
      name: 'openaiAudioTranscriptions.encode',
      stream: createOpenAISseWireEncoder,
    }),
    createDiscoverCandidatesStage<'openaiAudioTranscriptions'>({
      name: 'openaiAudioTranscriptions.discover-candidates',
      kind: 'transcription',
      supports: ({ upstream, model }) =>
        Object.hasOwn(targets, upstream.kind) && model.endpoints.openaiAudioTranscriptions !== undefined,
      onEmpty: ({ requestedModel, exists }) => ({
        http: localHttpHead(exists ? 400 : 404),
        outcome: {
          kind: 'error',
          source: 'local',
          error: openaiErrorPayload(
            exists
              ? `Model ${requestedModel} does not support the /audio/transcriptions endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          ),
        },
      }),
    }),
    createFailoverStage<'openaiAudioTranscriptions'>({ name: 'openaiAudioTranscriptions.failover' }),
    createMeasurePerformanceStage<'openaiAudioTranscriptions'>({
      name: 'openaiAudioTranscriptions.measure-performance',
      operation: 'audio_transcription',
      isInBandErrorEvent: ({ data }) => isOpenAIErrorPayload(data),
    }),
    storeUsage,
    createComputeUsageStage<'openaiAudioTranscriptions'>(openaiAudioTranscriptionsUsageOptions),
  ] as const;
  return Object.keys(targets).length > 0
    ? compose('openaiAudioTranscriptions.http', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('openaiAudioTranscriptions'),
        targets,
      })
    : compose('openaiAudioTranscriptions.http', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('openaiAudioTranscriptions'),
      });
};
