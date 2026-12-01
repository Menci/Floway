import { isJsonObject, isRawNumber } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantDelta,
  OpenAIChatCompletionsAssistantMessage,
  OpenAIChatCompletionsDelta,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsUsage,
} from '@floway-dev/protocols/openai-chat-completions';

type DeepSeekChatPayload = OpenAIChatCompletionsPayloadEx & {
  thinking?: { type: 'disabled' };
};

type DeepSeekAssistantMessage = OpenAIChatCompletionsAssistantMessage & {
  reasoning_text?: unknown;
  reasoning_opaque?: unknown;
  reasoning_items?: unknown;
  reasoning_content?: string;
};

type DeepSeekAssistantDelta = OpenAIChatCompletionsAssistantDelta & {
  reasoning_content?: unknown;
  reasoning_text?: unknown;
};

type DeepSeekUsage = OpenAIChatCompletionsUsage & {
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
};

const extractReasoningSummaryText = (items: unknown): string | undefined => {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of items) {
    if (!isJsonObject(item) || !Array.isArray(item.summary)) continue;
    for (const part of item.summary) {
      if (isJsonObject(part) && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
};

// DeepSeek requires reasoning_content on replayed assistant tool calls and does
// not accept OpenAI's reasoning_opaque signature or reasoning_items array.
// https://api-docs.deepseek.com/guides/thinking_mode
const deepSeekMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const extended: DeepSeekAssistantMessage = message;
  const { reasoning_text, reasoning_opaque, reasoning_items, ...rest } = extended;
  if (reasoning_text === undefined && reasoning_opaque === undefined && reasoning_items === undefined) return message;
  const text = typeof reasoning_text === 'string' ? reasoning_text : extractReasoningSummaryText(reasoning_items);
  if (text === undefined) return rest;
  const shaped: DeepSeekAssistantMessage = { ...rest, reasoning_content: text };
  return shaped;
};

// https://api-docs.deepseek.com/guides/thinking_mode
// https://api-docs.deepseek.com/guides/json_mode
export const deepSeekChatRequest = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  let next: OpenAIChatCompletionsPayloadEx = payload;
  if (next.reasoning_effort === 'none') {
    const { reasoning_effort: _effort, ...rest } = next;
    const shaped: DeepSeekChatPayload = { ...rest, thinking: { type: 'disabled' } };
    next = shaped;
  }
  if (next.response_format?.type === 'json_schema') {
    next = { ...next, response_format: { type: 'json_object' } };
  }
  const messages = next.messages.map(deepSeekMessage);
  return messages.some((message, index) => message !== next.messages[index]) ? { ...next, messages } : next;
};

const deepSeekDelta = (delta: OpenAIChatCompletionsDelta): OpenAIChatCompletionsDelta => {
  if (delta.role !== undefined && delta.role !== 'assistant') return delta;
  const extended: DeepSeekAssistantDelta = delta;
  if (typeof extended.reasoning_content !== 'string') return delta;
  const { reasoning_content, ...rest } = extended;
  if (extended.reasoning_text !== undefined) return rest;
  const shaped: DeepSeekAssistantDelta = { ...rest, reasoning_text: reasoning_content };
  return shaped;
};

const readFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (isRawNumber(value) && typeof value === 'object' && value !== null && 'rawJSON' in value && typeof value.rawJSON === 'string') {
    const parsed = Number(value.rawJSON);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

// https://api-docs.deepseek.com/guides/kv_cache
const deepSeekUsage = (usage: OpenAIChatCompletionsUsage): OpenAIChatCompletionsUsage => {
  const extended: DeepSeekUsage = usage;
  const { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, ...rest } = extended;
  if (hit === undefined && miss === undefined) return usage;
  const cached = readFiniteNumber(hit);
  if (cached === undefined) return rest;
  return {
    ...rest,
    prompt_tokens_details: {
      ...(isJsonObject(rest.prompt_tokens_details) ? rest.prompt_tokens_details : {}),
      cached_tokens: cached,
    },
  };
};

export const deepSeekChatEvent = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const choices = chunk.choices.map(choice => {
    const delta = deepSeekDelta(choice.delta);
    return delta === choice.delta ? choice : { ...choice, delta };
  });
  const next = choices.some((choice, index) => choice !== chunk.choices[index]) ? { ...chunk, choices } : chunk;
  if (next.usage == null) return next;
  const usage = deepSeekUsage(next.usage);
  return usage === next.usage ? next : { ...next, usage };
};
