import { alphaSearchStripUsageModelKeyStage } from './stages/strip-usage-model-key.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Pipeline } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface AlphaSearchEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: JsonObject;
}

export interface AlphaSearchEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'alphaSearch'>;
}

export type AlphaSearchEgressPipeline = Pipeline<
  AlphaSearchEgressEntry,
  AlphaSearchEgressExit,
  GatewayServices,
  keyof AlphaSearchEgressEntry,
  keyof AlphaSearchEgressExit
>;

export const createAlphaSearchEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): AlphaSearchEgressPipeline =>
  gatewayOperationFacts<'alphaSearch'>().compose('search:alpha-search:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<JsonObject>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
    stages: [
      alphaSearchStripUsageModelKeyStage,
    ],
    ending: createDispatchUpstreamStage<'alphaSearch'>({ name: 'dispatch-upstream:alpha-search' }),
    targets: providerTargetsForOperation(plugins, 'alphaSearch'),
  });
