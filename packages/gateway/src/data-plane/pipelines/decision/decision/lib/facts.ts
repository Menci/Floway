import { gatewayOperationFacts } from '../../../common/facts.ts';
import type { CanonicalDecisionResponse } from '@floway-dev/protocols/decision';

export interface DecisionExtraResponseFacts {
  readonly decodedDecision: CanonicalDecisionResponse;
}

export const decisionFacts = gatewayOperationFacts<'decision'>().extend<object, DecisionExtraResponseFacts>();
