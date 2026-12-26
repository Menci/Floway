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
import { readFiniteJsonNumber, type MaybeRaw } from '@floway-dev/json-shared';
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

type OpenAIChatPromptTokensDetails = NonNullable<OpenAIChatCompletionsUsageEx['prompt_tokens_details']> & {
  cache_write_tokens?: MaybeRaw<number>;
};

interface RawOpenAIChatCompletionsUsage extends OpenAIChatCompletionsUsageEx {
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
  cached_tokens?: unknown;
  reasoning_tokens?: unknown;
  prompt_tokens_details?: OpenAIChatPromptTokensDetails;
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
  usage: OpenAIChatCompletionsUsage,
  serviceTier: string | null | undefined,
): BillableUsage => {
  const extensions = usage as OpenAIChatCompletionsUsageEx;
  const cacheWrite = readFiniteJsonNumber(extensions.prompt_tokens_details?.cache_creation_input_tokens)
    ?? readFiniteJsonNumber((extensions.prompt_tokens_details as { cache_write_tokens?: MaybeRaw<number> } | undefined)?.cache_write_tokens)
    ?? 0;
  const promptTokens = readFiniteJsonNumber(usage.prompt_tokens);
  const completionTokens = readFiniteJsonNumber(usage.completion_tokens);
  if (promptTokens === undefined || completionTokens === undefined) {
    throw new RangeError(`OpenAI Chat Completions usage counts must be finite numbers: prompt=${String(usage.prompt_tokens)}, completion=${String(usage.completion_tokens)}`);
  }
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
