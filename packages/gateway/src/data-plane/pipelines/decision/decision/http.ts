import { createDecisionEgressPipeline } from './egress.ts';
import { decisionFacts } from './lib/facts.ts';
import { createDecisionEncodeStage } from './stages/encode.ts';
import { decisionEnterEgressStage } from './stages/enter-egress.ts';
import { createDecisionParseStage } from './stages/parse.ts';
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
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createDecisionHttpPipeline = (
  dialect: DecisionProtocol,
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> => decisionFacts.compose(`decision:${dialect}:http`, {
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
    createDecisionParseStage(dialect),
    createDecisionEncodeStage(dialect),
    createDiscoverCandidatesStage({
      kind: 'decision',
      name: `discover-candidates:decision:${dialect}`,
      filter: candidate => candidate.model.endpoints.decision !== undefined && candidate.model.decisionTarget !== undefined,
    }),
    createFailoverStage<'decision'>({
      name: `failover:decision:${dialect}`,
      onEmptyCandidates: ({ requestedModel, sawModel }) => ({
        source: 'local',
        status: sawModel ? 400 : 404,
        body: {
          error: {
            type: 'api_error',
            message: sawModel
              ? `Model ${requestedModel} does not support decision.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          },
        },
      }),
    }),
  ],
  ending: decisionEnterEgressStage,
  targets: {
    egress: createDecisionEgressPipeline(plugins),
  },
});
