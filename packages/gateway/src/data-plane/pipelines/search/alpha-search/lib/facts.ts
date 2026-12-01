import type { SearchResponseLength, WebSearchFilters, WebSearchOperation } from '../../../../../tools/web-search/operations.ts';
import { gatewayFactsFor } from '../../../common/facts.ts';

export interface AlphaSearchLocalBatch {
  readonly operations: readonly WebSearchOperation[];
  readonly filters: WebSearchFilters;
  readonly includeSearchActionSources: boolean;
  readonly responseLength?: SearchResponseLength;
}

export const alphaSearchSpace = gatewayFactsFor<'alphaSearch'>().extend<{
  alphaSearchBatch: AlphaSearchLocalBatch;
}>();
