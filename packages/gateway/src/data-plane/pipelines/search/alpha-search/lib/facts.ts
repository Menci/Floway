import { gatewayOperationFacts } from '../../../common/facts.ts';

export const alphaSearchOperationFacts = gatewayOperationFacts<'alphaSearch'>().extend<{
  readonly upstreamId: string;
}>();
