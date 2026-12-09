import { gatewayCoreSpaces } from '../common/index.ts';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

export const rerankCoreSpace = gatewayCoreSpaces.rerank.extend<
  Record<never, never>,
  { rerankUsage: RerankUsage }
>();
