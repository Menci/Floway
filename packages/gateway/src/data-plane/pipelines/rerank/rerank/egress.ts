import { rerankComputeUsageStage } from './stages/compute-usage.ts';
import { rerankParseUpstreamStage } from './stages/parse-upstream.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../common/facts.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createRerankEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'rerank'>().compose('rerank:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    candidate: required<ModelCandidate>(),
    payload: required<CanonicalRerankRequest>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'rerank'>>(),
    usage: required<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    recordUsageStage,
    createMeasurePerformanceStage<'rerank'>({ operation: 'rerank' }),
    rerankParseUpstreamStage,
    rerankComputeUsageStage,
  ],
  ending: createProviderDispatchStage<'rerank'>({ name: 'rerank:provider-dispatch' }),
  targets: providerTargetsForOperation(plugins, 'rerank'),
});
