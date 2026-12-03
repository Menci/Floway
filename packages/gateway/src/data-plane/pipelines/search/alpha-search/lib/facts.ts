import { gatewayOperationFacts } from '../../../common/facts.ts';

export interface AlphaSearchOperationExtraRequestFacts {
  readonly upstreamId: string;
}

export const alphaSearchOperationFacts = gatewayOperationFacts<'alphaSearch'>().extend<
  AlphaSearchOperationExtraRequestFacts
>();
