import {
  foldsExclusiveCacheTokens,
  openAICacheTokensFromUsage,
  tokenUsage,
} from '../../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { TokenUsage } from '@floway-dev/gateway-contracts';
import {
  billableServiceTier,
  isOpenAIUsageOnlyEventShape,
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import { hasFlag } from '@floway-dev/upstream';

export const tokenUsageFromOpenAICompletionsUsage = (
  usage: unknown,
  serviceTier: string | null | undefined,
  declaredExclusive: boolean,
  identity: string,
): TokenUsage | null => {
  if (!usage || typeof usage !== 'object') return null;
  const { prompt_tokens: promptTokens, completion_tokens: completionTokens } = usage as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
  };
  if (typeof promptTokens !== 'number' || typeof completionTokens !== 'number') return null;

  const { cacheRead, cacheWrite } = openAICacheTokensFromUsage(usage);
  const { total_tokens: totalTokens } = usage as { total_tokens?: unknown };
  const fold = foldsExclusiveCacheTokens(
    declaredExclusive,
    {
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      totalTokens: typeof totalTokens === 'number' ? totalTokens : undefined,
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
    const declaredExclusive = hasFlag(ctx.model.enabledFlags, 'usage-exclusive-cached-tokens');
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
    const declaredExclusive = hasFlag(ctx.model.enabledFlags, 'usage-exclusive-cached-tokens');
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
