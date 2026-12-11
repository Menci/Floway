import type { UsageQuantities } from '../../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../../shared/telemetry/types.ts';
import type { MeteringUsageOptions, UsageEntry } from '../../common/index.ts';
import { parseDecimalString } from '@floway-dev/protocols/common';
import type { CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

const rerankUsageEntries = (
  identity: TelemetryModelIdentity,
  result: CanonicalRerankResponse,
): readonly UsageEntry[] => {
  const quantities: UsageQuantities = {};
  if (result.searchUnits !== undefined) {
    quantities.rerank_searches = parseDecimalString(String(result.searchUnits));
  }
  if (result.totalTokens !== undefined) {
    quantities.input_tokens = parseDecimalString(String(result.totalTokens));
  }
  return [{
    identity,
    quantities,
  }];
};

export const rerankUsageOptions: MeteringUsageOptions<'rerank'> = {
  extractFromResult: (result, ctx) => rerankUsageEntries(ctx.identity, result),
};
