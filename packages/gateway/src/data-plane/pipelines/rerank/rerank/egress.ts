import { extractRerankUsage } from './lib/decode.ts';
import { rerankFacts } from './lib/facts.ts';
import { rerankParseUpstreamStage } from './stages/parse-upstream.ts';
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
  CanonicalRerankRequest,
  CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface RerankEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: CanonicalRerankRequest;
}

export interface RerankEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'rerank'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
  readonly decodedRerank?: CanonicalRerankResponse;
}

export type RerankEgressPipeline = Pipeline<
  RerankEgressEntry,
  RerankEgressExit,
  GatewayServices,
  keyof RerankEgressEntry,
  keyof RerankEgressExit
>;

export const createRerankEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): RerankEgressPipeline =>
  rerankFacts.compose('rerank:rerank:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalRerankRequest>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'rerank'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
      decodedRerank: optional<CanonicalRerankResponse>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'rerank'>({ operation: 'rerank' }),
      createComputeUsageStage<'rerank'>({
        name: 'compute-usage:rerank',
        extractFromResult: extractRerankUsage,
      }),
      rerankParseUpstreamStage,
    ],
    ending: createDispatchUpstreamStage<'rerank'>({ name: 'dispatch-upstream:rerank' }),
    targets: providerTargetsForOperation(plugins, 'rerank'),
  });
