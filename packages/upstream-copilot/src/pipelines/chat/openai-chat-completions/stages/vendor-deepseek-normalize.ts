import { copilotFactsFor } from '../../../common/facts.ts';
import { readUsageNumber } from '../lib/read-usage-number.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject, type JsonNumber } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessage,
  OpenAIChatCompletionsDelta,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

// DeepSeek wire-dialect normalization selected by the upstream model's flag.
// References:
// - https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// - https://api-docs.deepseek.com/guides/kv_cache
// - https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi

const synthesizeFromItems = (items: unknown): string | undefined => {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of items) {
    if (!isJsonObject(item) || !Array.isArray(item.summary)) continue;
    for (const summary of item.summary) {
      if (isJsonObject(summary) && typeof summary.text === 'string') parts.push(summary.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
};

const OUTBOUND_OMITTED_REASONING_KEYS = new Set(['reasoning_text', 'reasoning_opaque', 'reasoning_items']);

const rewriteOutboundMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const reasoningText: unknown = Reflect.get(message, 'reasoning_text');
  const reasoningItems: unknown = Reflect.get(message, 'reasoning_items');
  const hasOmitted = Object.hasOwn(message, 'reasoning_text')
    || Object.hasOwn(message, 'reasoning_opaque')
    || Object.hasOwn(message, 'reasoning_items');
  const text = typeof reasoningText === 'string' ? reasoningText : synthesizeFromItems(reasoningItems);
  if (!hasOmitted && text === undefined) return message;

  const rebuilt: OpenAIChatCompletionsAssistantMessage = { role: 'assistant' };
  for (const [key, value] of Object.entries(message)) {
    if (!OUTBOUND_OMITTED_REASONING_KEYS.has(key)) Reflect.set(rebuilt, key, value);
  }
  if (text !== undefined) Reflect.set(rebuilt, 'reasoning_content', text);
  return rebuilt;
};

const stripCanonicalReasoningSentinel = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  const disabled: OpenAIChatCompletionsPayloadEx & { thinking: { type: 'disabled' } } = {
    ...rest,
    thinking: { type: 'disabled' },
  };
  return disabled;
};

const downgradeJsonSchemaResponseFormat = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const rf = payload.response_format;
  if (rf?.type !== 'json_schema') return payload;
  return { ...payload, response_format: { type: 'json_object' } };
};

const rewriteOutboundPayload = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const withDisable = stripCanonicalReasoningSentinel(payload);
  const withResponseFormat = downgradeJsonSchemaResponseFormat(withDisable);
  return {
    ...withResponseFormat,
    messages: withResponseFormat.messages.map(rewriteOutboundMessage),
  };
};

const rewriteInboundDelta = (delta: OpenAIChatCompletionsDelta): OpenAIChatCompletionsDelta | null => {
  const reasoningContent: unknown = Reflect.get(delta, 'reasoning_content');
  if (typeof reasoningContent !== 'string') return null;

  const hasReasoningText = Reflect.get(delta, 'reasoning_text') !== undefined;
  const next: OpenAIChatCompletionsDelta = delta.role === undefined ? {} : { role: delta.role };
  for (const [key, value] of Object.entries(delta)) {
    if (key !== 'reasoning_content') Reflect.set(next, key, value);
  }
  if (!hasReasoningText) Reflect.set(next, 'reasoning_text', reasoningContent);
  return next;
};

const rewriteInboundDeltas = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  if (!Array.isArray(chunk.choices)) return chunk;
  let changed = false;
  const choices = chunk.choices.map(choice => {
    const nextDelta = rewriteInboundDelta(choice.delta);
    if (nextDelta === null) return choice;
    changed = true;
    return { ...choice, delta: nextDelta };
  });
  return changed ? { ...chunk, choices } : chunk;
};

const VENDOR_CACHE_FIELDS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] as const;

const rebuildUsage = (
  usage: NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
  cachedTokens: JsonNumber | undefined,
): NonNullable<OpenAIChatCompletionsStreamEvent['usage']> => {
  const next: NonNullable<OpenAIChatCompletionsStreamEvent['usage']> = { ...usage };
  for (const key of VENDOR_CACHE_FIELDS) Reflect.deleteProperty(next, key);
  if (cachedTokens !== undefined) {
    const details = isJsonObject(usage.prompt_tokens_details) ? { ...usage.prompt_tokens_details } : {};
    Reflect.set(details, 'cached_tokens', cachedTokens);
    Reflect.set(next, 'prompt_tokens_details', details);
  }
  return next;
};

const rewriteInboundUsage = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  const usage = chunk.usage;
  if (!isJsonObject(usage)) return chunk;
  const hasVendorField = Reflect.get(usage, 'prompt_cache_hit_tokens') !== undefined
    || Reflect.get(usage, 'prompt_cache_miss_tokens') !== undefined;
  if (!hasVendorField) return chunk;
  const hit = readUsageNumber(Reflect.get(usage, 'prompt_cache_hit_tokens'));
  return { ...chunk, usage: rebuildUsage(usage, hit) };
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const normalizeDeepSeek = space.defineStage({
  name: 'copilot.openaiChatCompletions.normalizeDeepSeek',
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
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    if (!facts.model.enabledFlags.includes('vendor-deepseek')) return await scope.next(facts);
    const nextPayload = rewriteOutboundPayload(facts.payload);
    const back = await scope.next({ ...facts, payload: nextPayload });
    const { outcome } = back;
    if (outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield { ok: true, value: rewriteInboundUsage(rewriteInboundDeltas(item.value)) };
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
