import { billableServiceTier, splitInclusiveInputTokens, type BillableUsage } from '@floway-dev/protocols/common';
import {
  openaiResponsesResultFromStreamEvent,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const nonNegativeSafeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

// `service_tier` reports the tier actually served and selects the matching
// pricing entry rather than the tier originally requested.
// https://developers.openai.com/api/docs/guides/priority-processing
export const billableUsageFromOpenAIResponsesResult = (
  response: {
    readonly usage?: OpenAIResponsesResultEx['usage'];
    readonly service_tier?: OpenAIResponsesResultEx['service_tier'];
  },
  warn: (message: string) => void,
): BillableUsage | null => {
  const usage = response.usage;
  if (!usage) return null;

  const inputTokens = nonNegativeSafeInt(usage.input_tokens);
  const outputTokens = nonNegativeSafeInt(usage.output_tokens);
  if (inputTokens === null || outputTokens === null) {
    warn(`Ignoring malformed OpenAI Responses usage counts: input=${String(usage.input_tokens)} output=${String(usage.output_tokens)}`);
    return null;
  }

  const details = usage.input_tokens_details as {
    readonly cached_tokens?: unknown;
    readonly cache_write_tokens?: unknown;
    readonly cache_creation_input_tokens?: unknown;
  } | undefined;
  const rawCacheRead = details?.cached_tokens;
  const rawCacheWrite = details?.cache_write_tokens ?? details?.cache_creation_input_tokens;

  const cacheRead = rawCacheRead == null ? 0 : nonNegativeSafeInt(rawCacheRead);
  const cacheWrite = rawCacheWrite == null ? 0 : nonNegativeSafeInt(rawCacheWrite);
  const tier = billableServiceTier(response.service_tier);

  if (cacheRead === null || cacheWrite === null) {
    warn(`Ignoring invalid cached-token counts in OpenAI Responses usage: cacheRead=${String(rawCacheRead)} cacheWrite=${String(rawCacheWrite)}`);
    return {
      input: inputTokens,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: outputTokens,
      ...(tier !== null ? { tier } : {}),
    };
  }

  let input: number;
  if (cacheRead + cacheWrite > inputTokens) {
    // Degrade safely without throwing RangeError on third-party usage anomalies.
    warn(`OpenAI Responses cache counts (${cacheRead} + ${cacheWrite}) exceed input_tokens (${inputTokens}); clamping non-cached input to 0`);
    input = 0;
  } else {
    input = splitInclusiveInputTokens(inputTokens, cacheRead, cacheWrite).input;
  }

  return {
    input,
    cacheRead,
    cacheWrite,
    // OpenAI Responses bills all cache writes at a single rate with no TTL split.
    cacheWrite1h: 0,
    output: outputTokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIResponsesEvent = (
  event: OpenAIResponsesStreamEventEx,
  warn: (message: string) => void,
): BillableUsage | null => {
  const response = openaiResponsesResultFromStreamEvent(event);
  return response === null ? null : billableUsageFromOpenAIResponsesResult(response, warn);
};
