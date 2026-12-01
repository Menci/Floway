import {
  foldsExclusiveCacheTokens,
  openAICacheTokensFromUsage,
  requestOnlyUsageMeasurement,
  tokenUsage,
  tokenUsageMeasurement,
  type UsageMeasurement,
} from '../../../common/lib/telemetry/usage.ts';
import type { ComputeUsageOptions } from '../../../common/stages/compute-usage.ts';
import {
  billableServiceTier,
  isJsonObject,
  isOpenAIUsageOnlyEventShape,
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import type { OpenAICompletionsResult, OpenAICompletionsStreamEvent } from '@floway-dev/protocols/openai-completions';

type CompletionWithTier<T> = T & { readonly service_tier?: unknown };

const serviceTierOf = (value: { readonly service_tier?: unknown }): string | null | undefined => {
  const tier = value.service_tier;
  return tier === null || typeof tier === 'string' ? tier : undefined;
};

const measureCompletionsUsage = (
  usage: unknown,
  tier: string | null | undefined,
  exclusive: boolean,
  identity: string,
): readonly UsageMeasurement[] | undefined => {
  if (!isJsonObject(usage)) return undefined;
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage;
  if (typeof input !== 'number' || typeof output !== 'number') return undefined;
  const { cacheRead, cacheWrite } = openAICacheTokensFromUsage(usage);
  const fold = foldsExclusiveCacheTokens(
    exclusive,
    {
      inputTokens: input,
      outputTokens: output,
      totalTokens: typeof total === 'number' ? total : undefined,
      cacheRead,
      cacheWrite,
    },
    identity,
  );
  const split = splitInclusiveInputTokens(
    fold ? input + cacheRead + cacheWrite : input,
    cacheRead,
    cacheWrite,
  );
  return [
    tokenUsageMeasurement(tokenUsage({
      input: split.input,
      input_cache_read: split.cacheRead,
      input_cache_write: split.cacheWrite,
      output,
      tier: billableServiceTier(tier),
    })),
  ];
};

export const openaiCompletionsUsageOptions: ComputeUsageOptions<'openaiCompletions'> = {
  name: 'openaiCompletions.compute-usage',
  result: (value, { upstream, model }) => {
    const exclusive = model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${upstream.id}/${model.id}`;
    const completion: CompletionWithTier<OpenAICompletionsResult> = value;
    return measureCompletionsUsage(completion.usage, serviceTierOf(completion), exclusive, identity)
      ?? [requestOnlyUsageMeasurement()];
  },
  stream: ({ upstream, model }) => {
    const exclusive = model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${upstream.id}/${model.id}`;
    let usage: unknown;
    let tier: string | null | undefined;
    return {
      frame(event: CompletionWithTier<OpenAICompletionsStreamEvent>) {
        const eventTier = serviceTierOf(event);
        if (eventTier !== undefined) tier = eventTier;
        if (isOpenAIUsageOnlyEventShape(event)) usage = event.usage;
        return undefined;
      },
      done: () => measureCompletionsUsage(usage, tier, exclusive, identity) ?? [requestOnlyUsageMeasurement()],
      error: () => measureCompletionsUsage(usage, tier, exclusive, identity),
    };
  },
};
