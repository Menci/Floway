import { gatewayOperationFacts } from '../../../common/facts.ts';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export interface RerankExtraResponseFacts {
  readonly decodedRerank: CanonicalRerankResponse;
}

export const rerankFacts = gatewayOperationFacts<'rerank'>().extend<object, RerankExtraResponseFacts>();
