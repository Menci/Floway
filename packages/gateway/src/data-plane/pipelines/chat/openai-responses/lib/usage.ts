import { foldsExclusiveCacheTokens } from '../../../common/lib/telemetry/usage.ts';
import { billableServiceTier, splitInclusiveInputTokens, type BillableUsage } from '@floway-dev/protocols/common';
import {
  openaiResponsesResultFromStreamEvent,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// service_tier reports the tier actually served and therefore selects the
// matching pricing entry rather than the tier originally requested.
// https://developers.openai.com/api/docs/guides/priority-processing
export const billableUsageFromOpenAIResponsesResult = (
  response: {
    readonly usage?: OpenAIResponsesResultEx['usage'];
    readonly service_tier?: OpenAIResponsesResultEx['service_tier'];
  },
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
    cacheWrite1h: 0,
    output: usage.output_tokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIResponsesEvent = (
  event: OpenAIResponsesStreamEventEx,
): BillableUsage | null => {
  const response = openaiResponsesResultFromStreamEvent(event);
  return response === null ? null : billableUsageFromOpenAIResponsesResult(response);
};

export const normalizeOpenAIResponsesResourceUsage = <Output extends { usage?: OpenAIResponsesResultEx['usage'] }>(
  output: Output,
  declaredExclusive: boolean,
  identity: string,
): Output => {
  const usage = output.usage;
  if (!usage) return output;
  const {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    input_tokens_details: details,
  } = usage;
  const cacheRead = details?.cached_tokens ?? 0;
  const cacheWrite = details?.cache_write_tokens ?? 0;
  if (cacheRead === 0 && cacheWrite === 0) return output;
  return foldsExclusiveCacheTokens(
    declaredExclusive,
    { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite },
    identity,
  )
    ? { ...output, usage: { ...usage, input_tokens: inputTokens + cacheRead + cacheWrite } }
    : output;
};
