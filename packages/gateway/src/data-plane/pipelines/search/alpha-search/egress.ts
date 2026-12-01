import { alphaSearchStripUsageModelKeyStage } from './stages/strip-usage-model-key.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../common/facts.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createAlphaSearchEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'alphaSearch'>().compose('alpha-search:egress', {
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
  ending: createProviderDispatchStage<'alphaSearch'>({ name: 'alpha-search:provider-dispatch' }),
  targets: providerTargetsForOperation(plugins, 'alphaSearch'),
});
