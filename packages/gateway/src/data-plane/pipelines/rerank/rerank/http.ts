import { createRerankEgressPipeline } from './egress.ts';
import { rerankFacts } from './lib/facts.ts';
import { createRerankEncodeStage } from './stages/encode.ts';
import { rerankEnterEgressStage } from './stages/enter-egress.ts';
import { rerankFilterCandidatesStage } from './stages/filter-candidates.ts';
import { createRerankParseStage } from './stages/parse.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createRerankHttpPipeline = (
  dialect: RerankSourceProtocol,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> => rerankFacts.compose(`rerank:${dialect}:http`, {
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
    createRerankParseStage(dialect),
    createRerankEncodeStage(dialect),
    createDiscoverCandidatesStage({ kind: 'rerank', name: `discover-candidates:rerank:${dialect}` }),
    rerankFilterCandidatesStage,
    createFailoverStage<'rerank'>({
      name: `failover:rerank:${dialect}`,
      onEmptyCandidates: ({ requestedModel, sawModel }) => ({
        source: 'local',
        status: sawModel ? 400 : 404,
        body: {
          error: {
            type: 'api_error',
            message: sawModel
              ? `Model ${requestedModel} does not support rerank.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          },
        },
      }),
    }),
  ],
  ending: rerankEnterEgressStage,
  targets: {
    egress: createRerankEgressPipeline(plugins),
  },
});
