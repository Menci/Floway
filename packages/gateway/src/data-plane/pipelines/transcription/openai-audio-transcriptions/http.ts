import { createOpenAIAudioTranscriptionsEgressPipeline } from './egress.ts';
import { openaiAudioTranscriptionsEncodeStage } from './stages/encode.ts';
import { openaiAudioTranscriptionsParseStage } from './stages/parse.ts';
import {
  gatewayOperationFacts,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIAudioTranscriptionsHttpPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> => gatewayOperationFacts<'openaiAudioTranscriptions'>().compose('transcription:openai-audio-transcriptions:http', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    openaiAudioTranscriptionsParseStage,
    openaiAudioTranscriptionsEncodeStage,
    createDiscoverCandidatesStage({
      kind: 'transcription',
      name: 'discover-candidates:openai-audio-transcriptions',
      filter: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
    }),
    createFailoverStage<'openaiAudioTranscriptions'>({
      name: 'failover:openai-audio-transcriptions',
      onEmptyCandidates: ({ requestedModel, sawModel }) => ({
        source: 'local',
        status: sawModel ? 400 : 404,
        body: {
          error: {
            type: 'api_error',
            message: sawModel
              ? `Model ${requestedModel} does not support the /audio/transcriptions endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          },
        },
      }),
    }),
  ],
  ending: createEnterEgressStage<'openaiAudioTranscriptions'>('enter-egress:openai-audio-transcriptions'),
  targets: {
    egress: createOpenAIAudioTranscriptionsEgressPipeline(plugins),
  },
});
