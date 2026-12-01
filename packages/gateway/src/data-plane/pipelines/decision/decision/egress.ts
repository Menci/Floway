import { decisionComputeUsageStage } from './stages/compute-usage.ts';
import { decisionParseUpstreamStage } from './stages/parse-upstream.ts';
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
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createDecisionEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'decision'>().compose('decision:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    candidate: required<ModelCandidate>(),
    payload: required<CanonicalDecisionRequest>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'decision'>>(),
    usage: required<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    recordUsageStage,
    createMeasurePerformanceStage<'decision'>({ operation: 'decision' }),
    decisionParseUpstreamStage,
    decisionComputeUsageStage,
  ],
  ending: createProviderDispatchStage<'decision'>({ name: 'decision:provider-dispatch' }),
  targets: providerTargetsForOperation(plugins, 'decision'),
});
