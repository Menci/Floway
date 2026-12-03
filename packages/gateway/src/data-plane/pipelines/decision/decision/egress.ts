import { extractDecisionUsage } from './lib/decode.ts';
import { decisionFacts } from './lib/facts.ts';
import { decisionParseUpstreamStage } from './stages/parse-upstream.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import type { UsageEntry } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type {
  CanonicalDecisionRequest,
  CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface DecisionEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: CanonicalDecisionRequest;
}

export interface DecisionEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'decision'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
  readonly decodedDecision?: CanonicalDecisionResponse;
}

export type DecisionEgressPipeline = Pipeline<
  DecisionEgressEntry,
  DecisionEgressExit,
  GatewayServices,
  keyof DecisionEgressEntry,
  keyof DecisionEgressExit
>;

export const createDecisionEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): DecisionEgressPipeline =>
  decisionFacts.compose('decision:decision:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalDecisionRequest>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'decision'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
      decodedDecision: optional<CanonicalDecisionResponse>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'decision'>({ operation: 'decision' }),
      createComputeUsageStage<'decision'>({
        name: 'compute-usage:decision',
        extractFromResult: extractDecisionUsage,
      }),
      decisionParseUpstreamStage,
    ],
    ending: createDispatchUpstreamStage<'decision'>({ name: 'dispatch-upstream:decision' }),
    targets: providerTargetsForOperation(plugins, 'decision'),
  });
