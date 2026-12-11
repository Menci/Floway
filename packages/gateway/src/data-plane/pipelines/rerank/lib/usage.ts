import type { UsageQuantities } from '../../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../../shared/telemetry/types.ts';
import type { MeteringUsageOptions, UsageEntry } from '../../common/index.ts';
import { parseDecimalString } from '@floway-dev/protocols/common';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

const rerankUsageEntries = (
  identity: TelemetryModelIdentity,
  usage: RerankUsage,
): readonly UsageEntry[] => {
  const quantities: UsageQuantities = {};
  if (usage.searchUnits !== undefined) {
    quantities.rerank_searches = parseDecimalString(String(usage.searchUnits));
  }
  if (usage.totalTokens !== undefined) {
    quantities.input_tokens = parseDecimalString(String(usage.totalTokens));
  }
  return [{
    identity,
    quantities,
  }];
};

export const rerankUsageOptions: MeteringUsageOptions<
  'rerank',
  { readonly 'rerank.usage'?: RerankUsage }
> = {
  extractFromResult: (_result, ctx) => rerankUsageEntries(ctx.identity, ctx['rerank.usage'] ?? {}),
  extractFromError: (_error, ctx) => (
    ctx['rerank.usage'] === undefined
      ? []
      : rerankUsageEntries(ctx.identity, ctx['rerank.usage'])
  ),
};
