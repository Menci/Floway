import { createOpenAIAudioTranscriptionsEgressPipeline } from './egress.ts';
import { openaiAudioTranscriptionsEncodeStage } from './stages/encode.ts';
import { openaiAudioTranscriptionsParseStage } from './stages/parse.ts';
import type { HttpPipelineEntryInput, HttpPipelineEntryOutput } from '../../../http/serve-pipeline-http.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIAudioTranscriptionsHttpPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => gatewayOperationFacts<'openaiAudioTranscriptions'>().compose('openai-audio-transcriptions:http', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    openaiAudioTranscriptionsParseStage,
    openaiAudioTranscriptionsEncodeStage,
    createResolveCandidatesStage({
      kind: 'transcription',
      name: 'openai-audio-transcriptions:resolve-candidates',
      filter: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
    }),
    createFailoverStage<'openaiAudioTranscriptions'>({
      name: 'openai-audio-transcriptions:failover',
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
  ending: createEnterEgressStage<'openaiAudioTranscriptions'>('openai-audio-transcriptions:enter-egress'),
  targets: {
    egress: createOpenAIAudioTranscriptionsEgressPipeline(plugins),
  },
});
