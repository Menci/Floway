import { createOpenAIEmbeddingsEgressPipeline } from './egress.ts';
import { openaiEmbeddingsEncodeStage } from './stages/encode.ts';
import { openaiEmbeddingsParseStage } from './stages/parse.ts';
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

export const createOpenAIEmbeddingsHttpPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => gatewayOperationFacts<'openaiEmbeddings'>().compose('openai-embeddings:http', {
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
    openaiEmbeddingsParseStage,
    openaiEmbeddingsEncodeStage,
    createResolveCandidatesStage({
      kind: 'embedding',
      name: 'openai-embeddings:resolve-candidates',
      filter: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
    }),
    createFailoverStage<'openaiEmbeddings'>({
      name: 'openai-embeddings:failover',
      onEmptyCandidates: ({ requestedModel, sawModel }) => ({
        source: 'local',
        status: sawModel ? 400 : 404,
        body: {
          error: {
            type: 'api_error',
            message: sawModel
              ? `Model ${requestedModel} does not support the /embeddings endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          },
        },
      }),
    }),
  ],
  ending: createEnterEgressStage<'openaiEmbeddings'>('openai-embeddings:enter-egress'),
  targets: {
    egress: createOpenAIEmbeddingsEgressPipeline(plugins),
  },
});
