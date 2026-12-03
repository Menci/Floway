import { createOpenAIEmbeddingsEgressPipeline } from './egress.ts';
import { openaiEmbeddingsEncodeStage } from './stages/encode.ts';
import { openaiEmbeddingsParseStage } from './stages/parse.ts';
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

export const createOpenAIEmbeddingsHttpPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> => gatewayOperationFacts<'openaiEmbeddings'>().compose('embedding:openai-embeddings:http', {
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
    openaiEmbeddingsParseStage,
    openaiEmbeddingsEncodeStage,
    createDiscoverCandidatesStage({
      kind: 'embedding',
      name: 'discover-candidates:openai-embeddings',
      filter: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
    }),
    createFailoverStage<'openaiEmbeddings'>({
      name: 'failover:openai-embeddings',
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
  ending: createEnterEgressStage<'openaiEmbeddings'>('enter-egress:openai-embeddings'),
  targets: {
    egress: createOpenAIEmbeddingsEgressPipeline(plugins),
  },
});
