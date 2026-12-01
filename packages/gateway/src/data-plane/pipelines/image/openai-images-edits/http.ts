import { createOpenAIImagesEditsEgressPipeline } from './egress.ts';
import { openaiImagesEditsFilterCandidatesStage } from './stages/filter-candidates.ts';
import { openaiImagesEditsParseStage } from './stages/parse.ts';
import type { HttpPipelineEntryInput, HttpPipelineEntryOutput } from '../../../http/serve-pipeline-http.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import { createOpenAIImagesEncodeStage } from '../common/stages/encode.ts';
import { createOpenAIImagesEnterEgressStage } from '../common/stages/enter-egress.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesEditsHttpPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => gatewayOperationFacts<'openaiImagesEdits'>().compose('openai-images-edits:http', {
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
    openaiImagesEditsParseStage,
    createOpenAIImagesEncodeStage<'openaiImagesEdits'>('openai-images-edits:encode'),
    createResolveCandidatesStage({ kind: 'image', name: 'openai-images-edits:resolve-candidates' }),
    openaiImagesEditsFilterCandidatesStage,
    createFailoverStage<'openaiImagesEdits'>({
      name: 'openai-images-edits:failover',
      onEmptyCandidates: ({ requestedModel, sawModel }) => ({
        source: 'local',
        status: sawModel ? 400 : 404,
        body: {
          error: {
            type: 'api_error',
            message: sawModel
              ? `Model ${requestedModel} does not support the /images/edits endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          },
        },
      }),
    }),
  ],
  ending: createOpenAIImagesEnterEgressStage<'openaiImagesEdits'>('openai-images-edits:enter-egress'),
  targets: {
    egress: createOpenAIImagesEditsEgressPipeline(plugins),
  },
});
