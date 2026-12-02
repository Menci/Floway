import {
  billableServiceTier,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantDeltaEx,
  OpenAIChatCompletionsReasoningItemEx,
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsUsageEx,
} from '@floway-dev/protocols/openai-chat-completions';

const nonNegativeSafeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export const billableUsageFromOpenAIChatCompletionsEvent = (
  event: OpenAIChatCompletionsStreamEvent,
  warn: (message: string) => void,
): BillableUsage | null => {
  const usage = event.usage;
  if (!usage) return null;

  const promptTokens = nonNegativeSafeInt(usage.prompt_tokens);
  const completionTokens = nonNegativeSafeInt(usage.completion_tokens);
  if (promptTokens === null || completionTokens === null) {
    warn(`Ignoring malformed OpenAI Chat Completions usage counts: prompt=${String(usage.prompt_tokens)} completion=${String(usage.completion_tokens)}`);
    return null;
  }

  const extensions = usage as OpenAIChatCompletionsUsageEx;
  const rawCacheRead = extensions.prompt_tokens_details?.cached_tokens;
  const rawCacheWrite = extensions.prompt_tokens_details?.cache_creation_input_tokens
    ?? extensions.prompt_tokens_details?.cache_write_tokens;

  const cacheRead = rawCacheRead == null ? 0 : nonNegativeSafeInt(rawCacheRead);
  const cacheWrite = rawCacheWrite == null ? 0 : nonNegativeSafeInt(rawCacheWrite);
  if (cacheRead === null || cacheWrite === null) {
    warn(`Ignoring invalid cached-token counts in OpenAI Chat Completions usage: cacheRead=${String(rawCacheRead)} cacheWrite=${String(rawCacheWrite)}`);
    const tier = billableServiceTier(event.service_tier);
    return {
      input: promptTokens,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: completionTokens,
      ...(tier !== null ? { tier } : {}),
    };
  }

  let input: number;
  if (cacheRead + cacheWrite > promptTokens) {
    // Degrade safely without throwing RangeError on third-party usage anomalies.
    warn(`OpenAI Chat Completions cache counts (${cacheRead} + ${cacheWrite}) exceed prompt_tokens (${promptTokens}); clamping non-cached input to 0`);
    input = 0;
  } else {
    input = splitInclusiveInputTokens(promptTokens, cacheRead, cacheWrite).input;
  }

  const tier = billableServiceTier(event.service_tier);
  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: completionTokens,
    ...(tier !== null ? { tier } : {}),
  };
};

// --- First-output-token detection ---

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

// Tool identity fields are envelopes; names and input are generated output.
// https://github.com/openai/openai-python/blob/ef676dbc199bc09d12a1d051f3b8b2486aa53dc2/src/openai/types/chat/chat_completion_chunk.py#L37-L79
const hasToolCallOutput = (
  call: {
    readonly function?: { readonly name?: string; readonly arguments?: string };
    readonly custom?: { readonly name?: string; readonly input?: string };
  },
): boolean =>
  nonEmptyString(call.function?.name)
  || nonEmptyString(call.function?.arguments)
  || nonEmptyString(call.custom?.name)
  || nonEmptyString(call.custom?.input);

// Readable reasoning can stream exclusively in structured carriers. Signatures
// and encrypted replay data alone do not establish a generated-text boundary.
// https://github.com/OpenRouterTeam/docs/blob/427f46bb902c41b6c475dc46e9541c2c4ab9cc90/guides/best-practices/reasoning-tokens.mdx
const hasReasoningDetailsOutput = (details: unknown): boolean =>
  Array.isArray(details) && details.some((detail: { readonly type?: string; readonly text?: string; readonly summary?: string }) =>
    (detail.type === 'reasoning.text' && nonEmptyString(detail.text))
    || (detail.type === 'reasoning.summary' && nonEmptyString(detail.summary)));

const hasReasoningItemsOutput = (items: unknown): boolean =>
  Array.isArray(items) && items.some((item: OpenAIChatCompletionsReasoningItemEx) =>
    item.type === 'reasoning' && item.summary?.some(part => nonEmptyString(part.text)) === true);

export const isOpenAIChatCompletionsOutputEvent = (event: OpenAIChatCompletionsStreamEvent): boolean =>
  Array.isArray(event.choices) && event.choices.some(choice => {
    const delta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx | undefined;
    if (!delta) return false;
    return nonEmptyString(delta.content)
      || nonEmptyString(delta.refusal)
      || nonEmptyString(delta.reasoning)
      || nonEmptyString(delta.reasoning_content)
      || nonEmptyString(delta.reasoning_text)
      || nonEmptyString(delta.audio?.data)
      || nonEmptyString(delta.audio?.transcript)
      || (delta.function_call !== undefined && hasToolCallOutput({ function: delta.function_call }))
      || delta.tool_calls?.some(hasToolCallOutput) === true
      || hasReasoningDetailsOutput(delta.reasoning_details)
      || hasReasoningItemsOutput(delta.reasoning_items);
  });
