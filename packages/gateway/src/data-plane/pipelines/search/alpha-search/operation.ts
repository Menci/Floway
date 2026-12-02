import { createAlphaSearchEgressPipeline } from './egress.ts';
import { alphaSearchOperationFacts } from './lib/facts.ts';
import { alphaSearchResolveCandidateStage } from './stages/resolve-candidate.ts';
import type { AlphaSearchOperationEntry, GatewayAuth } from '../../common/facts.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createAlphaSearchOperationPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => alphaSearchOperationFacts.compose('alpha-search:operation', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    requestedModel: required<string>(),
    upstreamId: required<string>(),
    payload: required<JsonObject>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'alphaSearch'>>(),
  },
  stages: [
    alphaSearchResolveCandidateStage,
  ],
  ending: createEnterEgressStage<'alphaSearch'>('alpha-search:enter-egress'),
  targets: {
    egress: createAlphaSearchEgressPipeline(plugins),
  },
});

export const createAlphaSearchOperationEntry = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): AlphaSearchOperationEntry => asEntry(createAlphaSearchOperationPipeline(plugins));
