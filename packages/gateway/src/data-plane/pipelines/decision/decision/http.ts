import { createDecisionEgressPipeline } from './egress.ts';
import { createDecisionEncodeStage } from './stages/encode.ts';
import { createDecisionParseStage } from './stages/parse.ts';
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
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createDecisionHttpPipeline = (
  dialect: DecisionProtocol,
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => gatewayOperationFacts<'decision'>().compose(`decision:${dialect}:http`, {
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
    createDecisionParseStage(dialect),
    createDecisionEncodeStage(dialect),
    createResolveCandidatesStage({
      kind: 'decision',
      name: `decision:${dialect}:resolve-candidates`,
      filter: candidate => candidate.model.endpoints.decision !== undefined && candidate.model.decisionTarget !== undefined,
    }),
    createFailoverStage<'decision'>({
      name: `decision:${dialect}:failover`,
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
  ending: createEnterEgressStage<'decision'>('decision:enter-egress'),
  targets: {
    egress: createDecisionEgressPipeline(plugins),
  },
});
