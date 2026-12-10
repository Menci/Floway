import { defineSpace } from '@floway-dev/pipeline';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

export const rerankUsageSpace = defineSpace<
  Record<never, never>,
  { rerankUsage: RerankUsage }
>();
