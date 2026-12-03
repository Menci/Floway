// DeepSeek wire-dialect normalizer for OpenAI Chat Completions. Always-attached;
// flag-gated by `vendor-deepseek`. Runs last among the gateway's interceptors
// so it has the final say on the outbound wire body and the first say on the
// inbound stream — the gateway's generic interceptors above it deal only in
// OpenAI-canonical form.
//
// Outbound (request → upstream):
//
// - `reasoning_effort: 'none'` is the gateway's canonical "no reasoning"
//   sentinel (produced when an Anthropic Messages source had `thinking: { type:
//   'disabled' }`, when an OpenAI Chat Completions source sent it literally, etc.). DeepSeek
//   doesn't accept 'none' in its `reasoning_effort` enum and instead uses
//   a top-level `thinking: { type: 'disabled' }` field. We strip the
//   sentinel and emit the DeepSeek form.
// - Assistant messages: rewrite `reasoning_text` → `reasoning_content` (and
//   synthesise `reasoning_content` from `reasoning_items.summary` when the
//   newer OpenAI shape is the only thing present). DeepSeek documents only
//   the scalar `reasoning_content` field and reports 400s when it is
//   omitted from the assistant-message replay of a multi-turn tool-call loop.
// - `response_format: { type: 'json_schema', … }` is downgraded to
//   `response_format: { type: 'json_object' }`. DeepSeek's structured-output
//   API supports only `json_object`; the schema body is dropped on the floor
//   rather than rejected by the upstream.
//
// Inbound (stream → client):
//
// - Each delta: rewrite `reasoning_content` → `reasoning_text` so downstream
//   gateway code sees the OpenAI shape.
//   (DeepSeek's flat `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
//   usage fields are normalized unconditionally by `normalize-usage.ts`.)
//
// References:
// - https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// - https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi

import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsAssistantMessageEx, OpenAIChatCompletionsAssistantDeltaEx, OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsReasoningItemEx, OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';

const synthesizeFromItems = (items: OpenAIChatCompletionsReasoningItemEx[] | null | undefined): string | undefined => {
  if (!items?.length) return undefined;
  const parts = items.flatMap(item => item.summary?.map(s => s.text) ?? []);
  return parts.length > 0 ? parts.join('') : undefined;
};

const rewriteOutboundMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  // `reasoning_opaque` is the OpenAI-canonical signature for cross-turn
  // reasoning replay; DeepSeek doesn't accept it, so it's dropped on the
  // floor when we project assistant messages onto `reasoning_content`.
  if (message.role !== 'assistant') return message;
  const { reasoning_text, reasoning_opaque: _opaque, reasoning_items, ...rest } = message as OpenAIChatCompletionsAssistantMessageEx;
  const text = typeof reasoning_text === 'string' ? reasoning_text : synthesizeFromItems(reasoning_items as OpenAIChatCompletionsReasoningItemEx[] | null | undefined);
  if (text === undefined) return rest as OpenAIChatCompletionsMessage;
  return { ...rest, reasoning_content: text } as OpenAIChatCompletionsMessage;
};

const stripCanonicalReasoningSentinel = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  return { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx;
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

const rewriteInboundDeltas = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  let changed = false;
  const choices = chunk.choices.map(choice => {
    const delta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx;
    if (typeof delta.reasoning_content !== 'string') return choice;

    const { reasoning_content, ...rest } = delta;
    changed = true;
    return {
      ...choice,
      delta: {
        ...rest,
        ...(delta.reasoning_text === undefined ? { reasoning_text: reasoning_content } : {}),
      },
    };
  });
  return changed ? { ...chunk, choices } : chunk;
};

export const withVendorDeepSeekOpenAIChatCompletionsNormalize: OpenAIChatCompletionsInterceptor = async (ctx, _gatewayCtx, run) => {
  if (!ctx.candidate.model.enabledFlags.has('vendor-deepseek')) return await run();

  ctx.payload = rewriteOutboundPayload(ctx.payload);

  const result = await run();
  if (result.type !== 'events') return result;

  return {
    ...result,
    events: (async function* () {
      for await (const frame of result.events) {
        if (frame.type !== 'event') {
          yield frame;
          continue;
        }
        const event = rewriteInboundDeltas(frame.event);
        yield event === frame.event ? frame : eventFrame(event);
      }
    })(),
  };
};
