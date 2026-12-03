import {
  openAICacheTokensFromUsage,
  shouldFoldExclusiveCacheTokens,
} from '../../../common/lib/usage-normalization.ts';
import {
  billableServiceTier,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';

const nonNegativeSafeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export const billableUsageFromOpenAICompletionsUsage = (
  usage: unknown,
  serviceTier: string | null | undefined,
  declaredExclusive: boolean,
  identity: string,
  warn: (message: string) => void,
): BillableUsage | null => {
  if (!usage || typeof usage !== 'object') return null;
  const record = usage as {
    readonly prompt_tokens?: unknown;
    readonly completion_tokens?: unknown;
    readonly total_tokens?: unknown;
  };
  const promptTokens = nonNegativeSafeInt(record.prompt_tokens);
  const completionTokens = nonNegativeSafeInt(record.completion_tokens);
  if (promptTokens === null || completionTokens === null) return null;

  const { cacheRead: rawCacheRead, cacheWrite: rawCacheWrite } = openAICacheTokensFromUsage(usage);
  const cacheRead = nonNegativeSafeInt(rawCacheRead);
  const cacheWrite = nonNegativeSafeInt(rawCacheWrite);
  const tier = billableServiceTier(serviceTier);

  if (cacheRead === null || cacheWrite === null) {
    warn(`Ignoring invalid cached-token counts in OpenAI Completions usage for ${identity}: cacheRead=${String(rawCacheRead)} cacheWrite=${String(rawCacheWrite)}`);
    return {
      input: promptTokens,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: completionTokens,
      ...(tier !== null ? { tier } : {}),
    };
  }

  const totalTokens = typeof record.total_tokens === 'number' ? record.total_tokens : undefined;
  const fold = shouldFoldExclusiveCacheTokens(
    declaredExclusive,
    {
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      totalTokens,
      cacheRead,
      cacheWrite,
    },
    identity,
    warn,
  );
  const inclusivePrompt = fold ? promptTokens + cacheRead + cacheWrite : promptTokens;
  let input: number;
  if (cacheRead + cacheWrite > inclusivePrompt) {
    warn(`OpenAI Completions cache counts (${cacheRead} + ${cacheWrite}) exceed prompt_tokens (${inclusivePrompt}) for ${identity}; clamping non-cached input to 0`);
    input = 0;
  } else {
    input = splitInclusiveInputTokens(inclusivePrompt, cacheRead, cacheWrite).input;
  }

  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: completionTokens,
    ...(tier !== null ? { tier } : {}),
  };
};
