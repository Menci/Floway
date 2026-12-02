import {
  anthropicMessagesUsageSnapshot,
  mergeAnthropicMessagesUsageSnapshot,
  splitAnthropicMessagesCacheCreationTokens,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesUsageSnapshot,
} from '@floway-dev/protocols/anthropic-messages';
import { billableServiceTier, type BillableUsage } from '@floway-dev/protocols/common';

const nonNegativeSafeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const safeSplitAnthropicCacheCreationTokens = (
  usage: AnthropicMessagesUsageSnapshot,
  warn: (message: string) => void,
): { readonly cacheWrite: number; readonly cacheWrite1h: number } => {
  const rawFlat = usage.cache_creation_input_tokens;
  const raw5m = usage.cache_creation?.ephemeral_5m_input_tokens;
  const raw1h = usage.cache_creation?.ephemeral_1h_input_tokens;

  let flat: number | undefined;
  if (rawFlat !== undefined) {
    const valid = nonNegativeSafeInt(rawFlat);
    if (valid === null) {
      warn(`Ignoring invalid cache_creation_input_tokens in Anthropic Messages usage: ${String(rawFlat)}`);
    } else {
      flat = valid;
    }
  }

  let cache5m: number | undefined;
  if (raw5m !== undefined) {
    const valid = nonNegativeSafeInt(raw5m);
    if (valid === null) {
      warn(`Ignoring invalid ephemeral_5m_input_tokens in Anthropic Messages usage: ${String(raw5m)}`);
    } else {
      cache5m = valid;
    }
  }

  let cache1h: number | undefined;
  if (raw1h !== undefined) {
    const valid = nonNegativeSafeInt(raw1h);
    if (valid === null) {
      warn(`Ignoring invalid ephemeral_1h_input_tokens in Anthropic Messages usage: ${String(raw1h)}`);
    } else {
      cache1h = valid;
    }
  }

  if (flat !== undefined) {
    if (cache5m !== undefined && cache1h !== undefined && cache5m + cache1h !== flat) {
      warn(`Anthropic Messages cache creation TTL counts (${cache5m} + ${cache1h}) do not equal cache_creation_input_tokens (${flat}); billing flat total as 5m cache write`);
      return { cacheWrite: flat, cacheWrite1h: 0 };
    }
    if (cache5m !== undefined && cache1h === undefined && cache5m > flat) {
      warn(`Anthropic Messages ephemeral_5m_input_tokens (${cache5m}) exceeds cache_creation_input_tokens (${flat}); billing flat total as 5m cache write`);
      return { cacheWrite: flat, cacheWrite1h: 0 };
    }
    if (cache1h !== undefined && cache5m === undefined && cache1h > flat) {
      warn(`Anthropic Messages ephemeral_1h_input_tokens (${cache1h}) exceeds cache_creation_input_tokens (${flat}); billing flat total as 1h cache write`);
      return { cacheWrite: 0, cacheWrite1h: flat };
    }
  }

  return splitAnthropicMessagesCacheCreationTokens({
    ...(flat !== undefined ? { cache_creation_input_tokens: flat } : {}),
    ...(cache5m !== undefined || cache1h !== undefined
      ? {
          cache_creation: {
            ...(cache5m !== undefined ? { ephemeral_5m_input_tokens: cache5m } : {}),
            ...(cache1h !== undefined ? { ephemeral_1h_input_tokens: cache1h } : {}),
          },
        }
      : {}),
  });
};

// Anthropic reports `input_tokens` exclusive of both cache buckets already,
// and splits cache creation by TTL.
export const billableUsageFromAnthropicMessagesUsage = (
  usage: AnthropicMessagesUsageSnapshot,
  warn: (message: string) => void,
): BillableUsage | null => {
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return null;

  const input = usage.input_tokens === undefined ? 0 : nonNegativeSafeInt(usage.input_tokens);
  const output = usage.output_tokens === undefined ? 0 : nonNegativeSafeInt(usage.output_tokens);
  if (input === null || output === null) {
    warn(`Ignoring malformed Anthropic Messages usage counts: input=${String(usage.input_tokens)} output=${String(usage.output_tokens)}`);
    return null;
  }

  let cacheRead = 0;
  if (usage.cache_read_input_tokens !== undefined) {
    const valid = nonNegativeSafeInt(usage.cache_read_input_tokens);
    if (valid === null) {
      warn(`Ignoring invalid cache_read_input_tokens in Anthropic Messages usage: ${String(usage.cache_read_input_tokens)}`);
    } else {
      cacheRead = valid;
    }
  }

  const { cacheWrite, cacheWrite1h } = safeSplitAnthropicCacheCreationTokens(usage, warn);
  const tier = billableServiceTier(usage.speed) ?? billableServiceTier(usage.service_tier);
  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    output,
    ...(tier !== null ? { tier } : {}),
  };
};

// Anthropic reports input accounting on `message_start` and output accounting
// on `message_delta`, so the running figure merges across both.
export const createAnthropicMessagesBillableUsageReader = (
  warn: (message: string) => void,
): (
  event: AnthropicMessagesStreamEventEx,
) => BillableUsage | null => {
  let merged = anthropicMessagesUsageSnapshot();
  return event => {
    if (event.type === 'message_start') merged = anthropicMessagesUsageSnapshot(event.message.usage);
    else if (event.type === 'message_delta' && event.usage !== undefined) {
      merged = mergeAnthropicMessagesUsageSnapshot(merged, event.usage);
    } else return null;
    return billableUsageFromAnthropicMessagesUsage(merged, warn);
  };
};
