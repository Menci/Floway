import {
  foldsExclusiveCacheTokens,
  foldsExclusiveReasoningTokens,
  tokenUsageFromBillableUsage,
  type BillableUsage,
  type ReasoningTokensAccounting,
} from '../../../../shared/metering/usage.ts';
import { requestOnlyUsageEntry, usageEntryFromTokenUsage, type StreamUsageAccumulator } from '../../../common/index.ts';
import type { MeteredModelIdentity } from '@floway-dev/gateway-contracts';
import { readFiniteJsonNumber, type MaybeRaw } from '@floway-dev/json-shared';

// Cumulative usage survives an interrupted stream. Without a reading, only a
// normally completed request counts towards request-based pricing.
export const latestBillableUsage = <Event>(
  identity: MeteredModelIdentity,
  read: (event: Event) => BillableUsage | null,
): StreamUsageAccumulator<Event> => {
  let latest: BillableUsage | null = null;
  return {
    observe: event => {
      latest = read(event) ?? latest;
    },
    finish: ({ completedNormally }) => {
      if (latest !== null) return [usageEntryFromTokenUsage(identity, tokenUsageFromBillableUsage(latest))];
      return completedNormally ? [requestOnlyUsageEntry(identity)] : [];
    },
  };
};

export interface OpenAIUsageAccounting {
  readonly declaredExclusive: boolean;
  readonly reasoningAccounting: ReasoningTokensAccounting;
  readonly identity: string;
}

// Reasoning evidence uses the inclusive input count. Only update the wire
// total when it still describes the output before folding reasoning.
export const inclusiveOpenAIUsage = <Usage extends { total_tokens?: MaybeRaw }>(
  usage: Usage,
  options: OpenAIUsageAccounting,
  inputKey: keyof Usage & ('prompt_tokens' | 'input_tokens'),
  outputKey: keyof Usage & ('completion_tokens' | 'output_tokens'),
  details: { cached_tokens?: MaybeRaw; cache_write_tokens?: MaybeRaw; cache_creation_input_tokens?: MaybeRaw } | undefined,
  reasoning: MaybeRaw | undefined,
): Usage => {
  let inputTokens = readFiniteJsonNumber(usage[inputKey]);
  const outputTokens = readFiniteJsonNumber(usage[outputKey]);
  if (inputTokens === undefined || outputTokens === undefined) return usage;

  const totalTokens = readFiniteJsonNumber(usage.total_tokens);
  const cacheRead = readFiniteJsonNumber(details?.cached_tokens) ?? 0;
  const cacheWrite = readFiniteJsonNumber(details?.cache_creation_input_tokens) ?? readFiniteJsonNumber(details?.cache_write_tokens) ?? 0;
  const reasoningTokens = readFiniteJsonNumber(reasoning) ?? 0;
  let result = usage;
  if ((cacheRead !== 0 || cacheWrite !== 0) && foldsExclusiveCacheTokens(
    options.declaredExclusive,
    { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite },
    options.identity,
  )) {
    inputTokens = inputTokens + cacheRead + cacheWrite;
    result = { ...usage, [inputKey]: inputTokens };
  }
  if (reasoningTokens > 0 && foldsExclusiveReasoningTokens(
    options.reasoningAccounting,
    { inputTokens, outputTokens, totalTokens, reasoningTokens },
    options.identity,
  )) {
    const output = outputTokens + reasoningTokens;
    result = { ...result, [outputKey]: output };
    if (totalTokens === inputTokens + outputTokens) result.total_tokens = inputTokens + output;
  }
  return result;
};
