import {
  foldsExclusiveCacheTokens,
  tokenUsageFromBillableUsage,
  type BillableUsage,
} from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import { readFiniteJsonNumber, requireFiniteJsonNumber } from '@floway-dev/json-shared';
import { billableServiceTier } from '@floway-dev/pricing';
import {
  splitInclusiveInputTokens,
} from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
  type OpenAIChatCompletionsUsageEx,
} from '@floway-dev/protocols/openai-chat-completions';

type OpenAIChatCompletionsUsage = NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

interface RawOpenAIChatCompletionsUsage extends OpenAIChatCompletionsUsageEx {
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
  cached_tokens?: unknown;
  reasoning_tokens?: unknown;
}

// Some OpenAI-compatible streaming endpoints (such as Cloudflare Workers AI:
// https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)
// emit an intermediate placeholder `usage` object whose prompt, completion, and
// total counts are all zero while `prompt_tokens_details.cached_tokens` is
// already populated, immediately before the final cumulative summary chunk.
export const isZeroTotalOpenAIChatUsage = (
  usage: OpenAIChatCompletionsUsage,
): boolean => (
  readFiniteJsonNumber(usage.prompt_tokens) === 0
  && readFiniteJsonNumber(usage.completion_tokens) === 0
  && readFiniteJsonNumber(usage.total_tokens) === 0
);

export const normalizeOpenAIChatUsageObject = (
  usage: OpenAIChatCompletionsUsage,
  options: { readonly declaredExclusive: boolean; readonly identity: string },
): OpenAIChatCompletionsUsage => {
  const raw: RawOpenAIChatCompletionsUsage = usage;
  let next: RawOpenAIChatCompletionsUsage | null = null;
  const ensureMutable = (): RawOpenAIChatCompletionsUsage => (next ??= { ...raw });

  // 1. Flat cache-read aliases -> prompt_tokens_details.cached_tokens.
  if (
    raw.prompt_cache_hit_tokens !== undefined
    || raw.prompt_cache_miss_tokens !== undefined
    || raw.cached_tokens !== undefined
  ) {
    const target = ensureMutable();
    const flatCached = readFiniteJsonNumber(raw.prompt_cache_hit_tokens) ?? readFiniteJsonNumber(raw.cached_tokens);
    delete target.prompt_cache_hit_tokens;
    delete target.prompt_cache_miss_tokens;
    delete target.cached_tokens;
    const existingDetails = raw.prompt_tokens_details;
    if (flatCached !== undefined && readFiniteJsonNumber(existingDetails?.cached_tokens) === undefined) {
      target.prompt_tokens_details = {
        ...existingDetails,
        cached_tokens: flatCached,
      };
    }
  }

  // 2. Flat reasoning_tokens -> completion_tokens_details.reasoning_tokens.
  if (raw.reasoning_tokens !== undefined) {
    const target = ensureMutable();
    const flatReasoning = readFiniteJsonNumber(raw.reasoning_tokens);
    delete target.reasoning_tokens;
    const existingDetails = raw.completion_tokens_details;
    if (flatReasoning !== undefined && readFiniteJsonNumber(existingDetails?.reasoning_tokens) === undefined) {
      target.completion_tokens_details = {
        ...existingDetails,
        reasoning_tokens: flatReasoning,
      };
    }
  }

  // 3. Exclusive cached-token fold (fail-loud RangeError via foldsExclusiveCacheTokens).
  const current = next ?? raw;
  const inputTokens = readFiniteJsonNumber(current.prompt_tokens);
  const outputTokens = readFiniteJsonNumber(current.completion_tokens);
  if (inputTokens !== undefined && outputTokens !== undefined) {
    const details = current.prompt_tokens_details;
    const cacheRead = readFiniteJsonNumber(details?.cached_tokens) ?? 0;
    const cacheWrite = readFiniteJsonNumber(details?.cache_creation_input_tokens)
      ?? readFiniteJsonNumber(details?.cache_write_tokens)
      ?? 0;
    if (cacheRead !== 0 || cacheWrite !== 0) {
      const fold = foldsExclusiveCacheTokens(
        options.declaredExclusive,
        {
          inputTokens,
          outputTokens,
          totalTokens: readFiniteJsonNumber(current.total_tokens),
          cacheRead,
          cacheWrite,
        },
        options.identity,
      );
      if (fold) {
        ensureMutable().prompt_tokens = inputTokens + cacheRead + cacheWrite;
      }
    }
  }

  return next ?? usage;
};

const billableUsageFromOpenAIChatCompletionsUsage = (
  usage: OpenAIChatCompletionsUsageEx,
  serviceTier: string | null | undefined,
): BillableUsage => {
  const cacheWrite = readFiniteJsonNumber(usage.prompt_tokens_details?.cache_creation_input_tokens)
    ?? readFiniteJsonNumber(usage.prompt_tokens_details?.cache_write_tokens)
    ?? 0;
  const promptTokens = requireFiniteJsonNumber(usage.prompt_tokens, 'OpenAI Chat Completions usage.prompt_tokens');
  const completionTokens = requireFiniteJsonNumber(usage.completion_tokens, 'OpenAI Chat Completions usage.completion_tokens');
  const { input, cacheRead } = splitInclusiveInputTokens(
    promptTokens,
    readFiniteJsonNumber(usage.prompt_tokens_details?.cached_tokens),
    cacheWrite,
  );
  const tier = billableServiceTier(serviceTier);
  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: completionTokens,
    ...(tier !== null ? { tier } : {}),
  };
};

const billableUsageFromOpenAIChatCompletionsEvent = (
  event: OpenAIChatCompletionsStreamEventEx,
): BillableUsage | null => {
  if (isOpenAIChatCompletionsErrorEvent(event)) return null;
  return event.usage ? billableUsageFromOpenAIChatCompletionsUsage(event.usage, event.service_tier) : null;
};

export const openaiChatCompletionsUsageOptions: MeteringUsageOptions<'openaiChatCompletions'> = {
  createStreamAccumulator: ctx => {
    let latestBillable: BillableUsage | null = null;
    return {
      observe: event => {
        const reported = billableUsageFromOpenAIChatCompletionsEvent(event);
        if (reported !== null) latestBillable = reported;
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== null) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
};

// Both turns are already metered by the target. Combine only the usage
// visible in the answer, including the SDK's flat token breakdowns.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts
const sumDetails = (left: object | undefined, right: object | undefined) => {
  const details: Record<string, unknown> = { ...right };
  for (const [key, value] of Object.entries(left ?? {})) {
    const count = readFiniteJsonNumber(value);
    if (count !== undefined) details[key] = count + (readFiniteJsonNumber(details[key]) ?? 0);
  }
  return details;
};

export const sumChatSearchUsage = (plan: OpenAIChatCompletionsUsage, answer: OpenAIChatCompletionsUsage): OpenAIChatCompletionsUsage => {
  const sum = (key: 'prompt_tokens' | 'completion_tokens') =>
    requireFiniteJsonNumber(plan[key], key) + requireFiniteJsonNumber(answer[key], key);
  const total = (usage: OpenAIChatCompletionsUsage) => usage.total_tokens == null
    ? requireFiniteJsonNumber(usage.prompt_tokens, 'prompt_tokens') + requireFiniteJsonNumber(usage.completion_tokens, 'completion_tokens')
    : requireFiniteJsonNumber(usage.total_tokens, 'total_tokens');
  return {
    ...answer,
    prompt_tokens: sum('prompt_tokens'),
    completion_tokens: sum('completion_tokens'),
    total_tokens: total(plan) + total(answer),
    ...(plan.prompt_tokens_details ? { prompt_tokens_details: sumDetails(plan.prompt_tokens_details, answer.prompt_tokens_details) } : {}),
    ...(plan.completion_tokens_details ? { completion_tokens_details: sumDetails(plan.completion_tokens_details, answer.completion_tokens_details) } : {}),
  };
};
