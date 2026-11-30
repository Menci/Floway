import { openaiChatCompletionsSpace } from '../lib/facts.ts';
import { required, transform, type ManagedStream, type ProducerScope, type Result } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  ProtocolStreamError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamServices,
} from '@floway-dev/upstream';

const { defineStage } = openaiChatCompletionsSpace;

export const normalizeDeepSeek = defineStage({
  name: 'custom.openaiChatCompletions.normalizeDeepSeek',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
  },
  execute: transform(scope => {
    let active = false;
    return {
      request: facts => {
        active = facts.model.enabledFlags.includes('vendor-deepseek');
        if (!active) return facts;
        const normalized = deepSeekChatRequest(facts.payload);
        return normalized === facts.payload ? facts : { ...facts, payload: normalized };
      },
      response: back => {
        if (!active || back.outcome.kind !== 'stream') return back;
        const stream = scope.wrapStream(back.outcome.stream, normalizeDeepSeekStream);
        return { ...back, outcome: { ...back.outcome, stream } };
      },
    };
  }),
});

const summaryParts = (items: unknown): string[] => {
  const parts: string[] = [];
  if (!Array.isArray(items)) return parts;
  for (const item of items) {
    if (!isJsonObject(item) || !Array.isArray(item.summary)) continue;
    for (const part of item.summary) {
      if (isJsonObject(part) && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return parts;
};

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// https://api-docs.deepseek.com/guides/kv_cache
// https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi
const deepSeekMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const assistant: OpenAIChatCompletionsAssistantMessageEx = message;
  if (!('reasoning_text' in assistant || 'reasoning_opaque' in assistant || 'reasoning_items' in assistant)) return message;
  const { reasoning_text: reasoning, reasoning_opaque: _opaque, reasoning_items: items, ...rest } = assistant;
  const summary = summaryParts(items);
  const text = typeof reasoning === 'string' ? reasoning : summary.length > 0 ? summary.join('') : undefined;
  if (text === undefined) return rest;
  const replay = { ...rest, reasoning_content: text };
  return replay;
};

const deepSeekChatRequest = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const messages = payload.messages.map(deepSeekMessage);
  let normalized = messages.some((message, index) => message !== payload.messages[index])
    ? { ...payload, messages }
    : payload;
  if (normalized.reasoning_effort === 'none') {
    const { reasoning_effort: _effort, ...rest } = normalized;
    const wire = { ...rest, thinking: { type: 'disabled' } };
    normalized = wire;
  }
  return normalized.response_format?.type === 'json_schema'
    ? { ...normalized, response_format: { type: 'json_object' } }
    : normalized;
};

const deepSeekDeltas = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const choices = chunk.choices.map(choice => {
    const { delta } = choice;
    if (!('reasoning_content' in delta) || typeof delta.reasoning_content !== 'string') return choice;
    const { reasoning_content: content, ...rest } = delta;
    const reasoning = 'reasoning_text' in delta ? delta.reasoning_text : undefined;
    const rewritten = { ...rest, ...(reasoning === undefined ? { reasoning_text: content } : {}) };
    return { ...choice, delta: rewritten };
  });
  return choices.some((choice, index) => choice !== chunk.choices[index]) ? { ...chunk, choices } : chunk;
};

type DeepSeekUsage = NonNullable<OpenAIChatCompletionsStreamEvent['usage']> & {
  prompt_cache_hit_tokens?: unknown;
  prompt_cache_miss_tokens?: unknown;
};

const normalizeDeepSeekEvent = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const normalized = deepSeekDeltas(chunk);
  const usage: DeepSeekUsage | null | undefined = normalized.usage;
  if (!isJsonObject(usage)) return normalized;
  const hit: unknown = usage.prompt_cache_hit_tokens;
  const miss: unknown = usage.prompt_cache_miss_tokens;
  if (hit === undefined && miss === undefined) return normalized;
  const { prompt_cache_hit_tokens: _hit, prompt_cache_miss_tokens: _miss, ...updated } = usage;
  if (typeof hit === 'number' && Number.isFinite(hit)) {
    const details = updated.prompt_tokens_details;
    updated.prompt_tokens_details = { ...(isJsonObject(details) ? details : {}), cached_tokens: hit };
  }
  return { ...normalized, usage: updated };
};

const normalizeDeepSeekStream = async function* (
  source: ManagedStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>,
  producer: ProducerScope<UpstreamServices>,
): AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError>, void, unknown> {
  for await (const item of producer.read(source)) {
    if (!item.ok) {
      yield item;
      return;
    }
    const value = normalizeDeepSeekEvent(item.value);
    yield value === item.value ? item : { ok: true, value };
  }
};
