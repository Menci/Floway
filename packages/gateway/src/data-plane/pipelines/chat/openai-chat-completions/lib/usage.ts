import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../../shared/json-helpers.ts';
import {
  foldsExclusiveCacheTokens,
  tokenUsageFromBillableUsage,
} from '../../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import {
  billableServiceTier,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
  type OpenAIChatCompletionsUsageEx,
} from '@floway-dev/protocols/openai-chat-completions';

const FLAT_CACHE_FIELDS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'cached_tokens'] as const;

export const normalizeOpenAIChatUsageObject = (
  usage: JsonObject,
  options: { readonly declaredExclusive: boolean; readonly identity: string },
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  // 1. Flat cache-read aliases -> prompt_tokens_details.cached_tokens.
  if (FLAT_CACHE_FIELDS.some(field => usage[field] !== undefined)) {
    const target = ensureMutable();
    const flatCached = readJsonNumber(usage.prompt_cache_hit_tokens) ?? readJsonNumber(usage.cached_tokens);
    for (const field of FLAT_CACHE_FIELDS) delete target[field];
    const existingDetails = asJsonObject(usage.prompt_tokens_details);
    if (flatCached != null && readJsonNumber(existingDetails?.cached_tokens) == null) {
      target.prompt_tokens_details = {
        ...(existingDetails ?? {}),
        cached_tokens: flatCached,
      };
    }
  }

  // 2. Flat reasoning_tokens -> completion_tokens_details.reasoning_tokens.
  if (usage.reasoning_tokens !== undefined) {
    const target = ensureMutable();
    const flatReasoning = readJsonNumber(usage.reasoning_tokens);
    delete target.reasoning_tokens;
    const existingDetails = asJsonObject(usage.completion_tokens_details);
    if (flatReasoning != null && readJsonNumber(existingDetails?.reasoning_tokens) == null) {
      target.completion_tokens_details = {
        ...(existingDetails ?? {}),
        reasoning_tokens: flatReasoning,
      };
    }
  }

  // 3. Exclusive cached-token fold (fail-loud RangeError via foldsExclusiveCacheTokens).
  const current = next ?? usage;
  const inputTokens = readJsonNumber(current.prompt_tokens);
  const outputTokens = readJsonNumber(current.completion_tokens);
  if (inputTokens != null && outputTokens != null) {
    const details = asJsonObject(current.prompt_tokens_details);
    const cacheRead = readJsonNumber(details?.cached_tokens) ?? 0;
    const cacheWrite = readJsonNumber(details?.cache_creation_input_tokens)
      ?? readJsonNumber(details?.cache_write_tokens)
      ?? 0;
    if (cacheRead !== 0 || cacheWrite !== 0) {
      const fold = foldsExclusiveCacheTokens(
        options.declaredExclusive,
        {
          inputTokens,
          outputTokens,
          totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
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

type OpenAIChatCompletionsUsage = NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

export const billableUsageFromOpenAIChatCompletionsUsage = (
  usage: OpenAIChatCompletionsUsage,
  serviceTier: string | null | undefined,
): BillableUsage => {
  const extensions = usage as OpenAIChatCompletionsUsageEx;
  const cacheWrite = extensions.prompt_tokens_details?.cache_creation_input_tokens
    ?? (extensions.prompt_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens
    ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(
    usage.prompt_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    cacheWrite,
  );
  const tier = billableServiceTier(serviceTier);
  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: usage.completion_tokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIChatCompletionsEvent = (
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
