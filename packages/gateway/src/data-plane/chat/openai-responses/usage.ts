import { billableServiceTier, isJsonObject, splitInclusiveInputTokens, type BillableUsage } from '@floway-dev/protocols/common';
import { openaiResponsesResultFromStreamEvent, type OpenAIResponsesResultEx, type OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesUsage = NonNullable<OpenAIResponsesResultEx['usage']>;

const sumTokenDetails = (
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  const entries: [string, unknown][] = [];
  const keys = new Set([
    ...(left === undefined ? [] : Object.keys(left)),
    ...(right === undefined ? [] : Object.keys(right)),
  ]);
  for (const key of keys) {
    const leftValue = left?.[key];
    const rightValue = right?.[key];
    if (typeof leftValue === 'number' || typeof rightValue === 'number') {
      entries.push([key, (typeof leftValue === 'number' ? leftValue : 0) + (typeof rightValue === 'number' ? rightValue : 0)]);
    } else if (isJsonObject(leftValue) || isJsonObject(rightValue)) {
      entries.push([key, sumTokenDetails(
        isJsonObject(leftValue) ? leftValue : undefined,
        isJsonObject(rightValue) ? rightValue : undefined,
      )]);
    }
  }
  return Object.fromEntries(entries);
};

// Combines wire `usage` across stitched OpenAI Responses turns (server-tool
// loops, compaction fallback, and compaction decryption replays). Single-turn
// reports pass through verbatim; multi-turn sums accumulate top-level counts
// and every numeric or nested token-count breakdown inside
// `input_tokens_details` and `output_tokens_details` (`cached_tokens`,
// `cache_write_tokens`, `cache_write_tokens_details`, modality counts, and
// `reasoning_tokens`).
export const sumOpenAIResponsesUsage = (
  left: OpenAIResponsesUsage | null | undefined,
  right: OpenAIResponsesUsage | null | undefined,
): OpenAIResponsesUsage | undefined => {
  if (left == null) return right ?? undefined;
  if (right == null) return left;
  const leftInput = left.input_tokens_details ?? undefined;
  const rightInput = right.input_tokens_details ?? undefined;
  const leftOutput = left.output_tokens_details ?? undefined;
  const rightOutput = right.output_tokens_details ?? undefined;
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
    ...(leftInput !== undefined || rightInput !== undefined
      ? {
          input_tokens_details: {
            cached_tokens: (leftInput?.cached_tokens ?? 0) + (rightInput?.cached_tokens ?? 0),
            ...sumTokenDetails(leftInput, rightInput),
          } as NonNullable<OpenAIResponsesUsage['input_tokens_details']>,
        }
      : {}),
    ...(leftOutput !== undefined || rightOutput !== undefined
      ? {
          output_tokens_details: {
            reasoning_tokens: (leftOutput?.reasoning_tokens ?? 0) + (rightOutput?.reasoning_tokens ?? 0),
            ...sumTokenDetails(leftOutput, rightOutput),
          } as NonNullable<OpenAIResponsesUsage['output_tokens_details']>,
        }
      : {}),
  };
};

// service_tier reports the tier actually served and therefore selects the
// matching pricing entry rather than the tier originally requested.
// https://developers.openai.com/api/docs/guides/priority-processing
// Takes the two fields it reads rather than a whole result, so a compaction
// body can be priced through the same helper.
export const billableUsageFromOpenAIResponsesResult = (
  response: { readonly usage?: OpenAIResponsesResultEx['usage']; readonly service_tier?: OpenAIResponsesResultEx['service_tier'] },
): BillableUsage | null => {
  const usage = response.usage;
  if (!usage) return null;
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(
    usage.input_tokens,
    usage.input_tokens_details?.cached_tokens,
    cacheWrite,
  );
  const tier = billableServiceTier(response.service_tier);
  return {
    input,
    cacheRead,
    cacheWrite,
    // OpenAI Responses has no cache-write TTL split; every write bills at one rate.
    cacheWrite1h: 0,
    output: usage.output_tokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIResponsesEvent = (event: OpenAIResponsesStreamEventEx): BillableUsage | null => {
  const response = openaiResponsesResultFromStreamEvent(event);
  return response === null ? null : billableUsageFromOpenAIResponsesResult(response);
};
