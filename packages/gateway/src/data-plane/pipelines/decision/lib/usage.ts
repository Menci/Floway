import type { TokenUsage } from '../../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../../shared/telemetry/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
  type UsageEntry,
} from '../../common/index.ts';
import { splitInclusiveInputTokens } from '@floway-dev/protocols/common';
import type { DecisionUsage as ProtocolDecisionUsage } from '@floway-dev/protocols/decision';

// Decision models bill disjoint input and prompt-caching tokens; output tokens
// carry no charge and are omitted from the settled TokenUsage.
export const decisionTokenUsage = (usage: ProtocolDecisionUsage): TokenUsage | null => {
  if (usage.inputTokens === undefined) return null;
  const { input, cacheRead, cacheWrite } = splitInclusiveInputTokens(
    usage.inputTokens,
    usage.cachedTokens,
    usage.cacheWriteTokens,
  );
  return tokenUsage({
    input,
    input_cache_read: cacheRead,
    input_cache_write: cacheWrite,
  });
};

const decisionUsageEntries = (
  identity: TelemetryModelIdentity,
  tokens: TokenUsage | null,
): readonly UsageEntry[] => [
  tokens === null
    ? requestOnlyUsageEntry(identity)
    : usageEntryFromTokenUsage(identity, tokens),
];

export const decisionUsageOptions: MeteringUsageOptions<
  'decision',
  { readonly 'decision.usage'?: TokenUsage | null }
> = {
  extractFromResult: (_result, ctx) => decisionUsageEntries(ctx.identity, ctx['decision.usage'] ?? null),
  extractFromError: (_error, ctx) => (
    ctx['decision.usage'] === undefined
      ? []
      : decisionUsageEntries(ctx.identity, ctx['decision.usage'])
  ),
};
