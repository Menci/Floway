import {
  foldsExclusiveCacheTokens,
  openAICacheTokensFromUsage,
  tokenUsage,
} from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { TokenUsage } from '@floway-dev/gateway-contracts';
import { isJsonObject, readFiniteJsonNumber } from '@floway-dev/json-shared';
import { billableServiceTier } from '@floway-dev/pricing';
import {
  isOpenAIUsageOnlyEventShape,
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';

export const tokenUsageFromOpenAICompletionsUsage = (
  usage: unknown,
  serviceTier: string | null | undefined,
  declaredExclusive: boolean,
  identity: string,
): TokenUsage | null => {
  if (!isJsonObject(usage)) return null;
  const promptTokens = readFiniteJsonNumber(usage.prompt_tokens);
  const completionTokens = readFiniteJsonNumber(usage.completion_tokens);
  if (promptTokens === undefined || completionTokens === undefined) return null;

  const { cacheRead, cacheWrite } = openAICacheTokensFromUsage(usage);
  const totalTokens = readFiniteJsonNumber(usage.total_tokens);
  const fold = foldsExclusiveCacheTokens(
    declaredExclusive,
    {
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      totalTokens,
      cacheRead,
      cacheWrite,
    },
    identity,
  );
  const split = splitInclusiveInputTokens(
    fold ? promptTokens + cacheRead + cacheWrite : promptTokens,
    cacheRead,
    cacheWrite,
  );
  const tier = billableServiceTier(serviceTier);
  return tokenUsage({
    input: split.input,
    input_cache_read: split.cacheRead,
    input_cache_write: split.cacheWrite,
    output: completionTokens,
    ...(tier !== null ? { tier } : {}),
  });
};

export const openaiCompletionsUsageOptions: MeteringUsageOptions<'openaiCompletions'> = {
  extractFromResult: (result, ctx) => {
    const declaredExclusive = ctx.model.options.usageCachedTokensAccounting === 'exclusive';
    const identity = `${ctx.upstream.id}/${ctx.model.id}`;
    const parsed = tokenUsageFromOpenAICompletionsUsage(
      result.usage,
      result.service_tier,
      declaredExclusive,
      identity,
    );
    return [usageEntryFromTokenUsage(ctx.identity, parsed)];
  },
  createStreamAccumulator: ctx => {
    let streamingUsageBlock: unknown = null;
    let streamingServiceTier: string | null | undefined;
    const declaredExclusive = ctx.model.options.usageCachedTokensAccounting === 'exclusive';
    const identity = `${ctx.upstream.id}/${ctx.model.id}`;

    return {
      observe: event => {
        if (isOpenAICompletionsErrorEvent(event)) return;
        if (event.service_tier !== undefined) streamingServiceTier = event.service_tier;
        if (!isOpenAIUsageOnlyEventShape(event)) return;
        streamingUsageBlock = event.usage;
      },
      finish: ({ completedNormally }) => {
        if (streamingUsageBlock !== null) {
          const parsed = tokenUsageFromOpenAICompletionsUsage(
            streamingUsageBlock,
            streamingServiceTier,
            declaredExclusive,
            identity,
          );
          return [usageEntryFromTokenUsage(ctx.identity, parsed)];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
};
