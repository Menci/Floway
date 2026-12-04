import type { TokenUsage } from '../../../../repo/types.ts';
import {
  foldsExclusiveCacheTokens,
  openAICacheTokensFromUsage,
  tokenUsage,
} from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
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

export const openaiCompletionsComputeUsageStage = createComputeUsageStage<'openaiCompletions'>({
  name: 'openai-completions:compute-usage',
  extractFromResult: (result, ctx) => {
    const record = result as unknown as { usage?: unknown; service_tier?: string | null };
    const declaredExclusive = hasFlag(ctx.candidate.model.enabledFlags, 'usage-exclusive-cached-tokens');
    const identity = `${ctx.candidate.upstream.id}/${ctx.candidate.model.id}`;
    const parsed = tokenUsageFromOpenAICompletionsUsage(
      record.usage,
      record.service_tier,
      declaredExclusive,
      identity,
    );
    return [usageEntryFromTokenUsage(ctx.identity, parsed)];
  },
  createStreamAccumulator: ctx => {
    let streamingUsageBlock: unknown = null;
    let streamingServiceTier: string | null | undefined;
    const declaredExclusive = hasFlag(ctx.candidate.model.enabledFlags, 'usage-exclusive-cached-tokens');
    const identity = `${ctx.candidate.upstream.id}/${ctx.candidate.model.id}`;

    return {
      observe: event => {
        if (isOpenAICompletionsErrorEvent(event)) return;
        const root = event as unknown as { service_tier?: string | null; usage?: unknown };
        if (root.service_tier !== undefined) streamingServiceTier = root.service_tier;
        if (!isOpenAIUsageOnlyEventShape(event)) return;
        streamingUsageBlock = root.usage;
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
});
