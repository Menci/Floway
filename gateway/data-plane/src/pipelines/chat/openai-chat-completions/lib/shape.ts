import { chatTargetPicker } from '../../common/index.ts';
import { concatTextValues, isTextValue, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsAssistantDeltaEx,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsReasoningItemEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const openaiChatCompletionsTargetPicker = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
]);

// ── Target request shaping (shared by native and translated requests) ─────────

export const shapeOpenAIChatCompletionsRequestPayload = <TText extends TextValue = string>(
  sourcePayload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  // Always enable `stream_options.include_usage: true` upstream so billing and
  // non-streaming reassembly receive usage frames; `encode-protocol-response`
  // strips the usage-only chunk if the client did not request it.
  // https://platform.openai.com/docs/api-reference/chat/create
  let next: OpenAIChatCompletionsPayloadEx<TText> = {
    ...sourcePayload,
    stream_options: sourcePayload.stream_options
      ? { ...sourcePayload.stream_options, include_usage: true }
      : { include_usage: true },
  };

  if (options.emptyToolsToolChoiceNone && Array.isArray(next.tools) && next.tools.length === 0) {
    next = { ...next, tool_choice: 'none' };
  }

  if (options.stripPromptCacheKey && next.prompt_cache_key !== undefined) {
    const { prompt_cache_key: _stripped, ...rest } = next;
    next = rest;
  }

  return next;
};

// ── Target role compatibility & vendor dialect normalizers ────────────────────

export const applyOpenAIChatRoleCompatibility = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  const instructionRole = options.instructionRole;
  const rewriteMidConvSystemToUser = options.inlineSystem === 'rewrite-all';
  if (instructionRole === 'preserve' && !rewriteMidConvSystemToUser) return payload;

  if (instructionRole === 'user') {
    const needsEmptySystem = payload.messages[0]?.role !== 'user';
    let mutated = needsEmptySystem;
    const messages = payload.messages.map((message): OpenAIChatCompletionsMessageEx<TText> => {
      if (message.role === 'system' || message.role === 'developer') {
        mutated = true;
        return { ...message, role: 'user' };
      }
      return message;
    });
    if (needsEmptySystem) messages.unshift({ role: 'system', content: '' as TText });
    return mutated ? { ...payload, messages } : payload;
  }

  let crossedLeadingSystemRun = false;
  let mutated = false;
  const messages = payload.messages.map((message): OpenAIChatCompletionsMessageEx<TText> => {
    let mapped: OpenAIChatCompletionsMessageEx<TText> = message;
    if (instructionRole === 'developer' && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    else if (instructionRole === 'system' && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    if (mapped !== message) mutated = true;
    return mapped;
  });
  return mutated ? { ...payload, messages } : payload;
};

// DeepSeek normalizer:
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi
const synthesizeReasoningFromItems = <TText extends TextValue = string>(
  items: OpenAIChatCompletionsReasoningItemEx<TText>[] | null | undefined,
): TText | undefined => {
  if (!items?.length) return undefined;
  const parts = items.flatMap(item => item.summary?.map(summary => summary.text) ?? []);
  return parts.length > 0 ? concatTextValues(...parts) as TText : undefined;
};

const rewriteDeepSeekOutboundMessage = <TText extends TextValue = string>(
  message: OpenAIChatCompletionsMessageEx<TText>,
): OpenAIChatCompletionsMessageEx<TText> => {
  if (message.role !== 'assistant') return message;
  const { reasoning_text, reasoning_opaque: _opaque, reasoning_items, ...rest } = message;
  const text = isTextValue(reasoning_text)
    ? reasoning_text
    : synthesizeReasoningFromItems(reasoning_items as OpenAIChatCompletionsReasoningItemEx<TText>[] | null | undefined);
  if (text === undefined) return rest;
  return { ...rest, reasoning_content: text };
};

export const normalizeVendorDeepSeekOutbound = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
): OpenAIChatCompletionsPayloadEx<TText> => {
  let next = payload;
  if (next.reasoning_effort === 'none') {
    const { reasoning_effort: _stripped, ...rest } = next;
    next = { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx<TText>;
  }
  if (next.response_format?.type === 'json_schema') {
    next = { ...next, response_format: { type: 'json_object' } };
  }
  return {
    ...next,
    messages: next.messages.map(rewriteDeepSeekOutboundMessage),
  };
};

export const rewriteDeepSeekInboundDeltas = (
  chunk: OpenAIChatCompletionsStreamEvent,
): OpenAIChatCompletionsStreamEvent => {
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

// Qwen normalizer:
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeVendorQwenOutbound = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx<TText>;
};

// Mistral normalizer (pydantic `extra=forbid`):
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
const MISTRAL_REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'safe_prompt',
]);
const MISTRAL_STREAM_OPTIONS_FIELDS = new Set(['include_usage']);
const MISTRAL_MESSAGE_FIELDS_BY_ROLE: Record<string, ReadonlySet<string>> = {
  system: new Set(['role', 'content']),
  user: new Set(['role', 'content']),
  assistant: new Set(['role', 'content', 'tool_calls', 'prefix']),
  tool: new Set(['role', 'content', 'tool_call_id', 'name']),
};
const MISTRAL_TOOL_CALL_FIELDS = new Set(['id', 'type', 'function', 'index']);
const MISTRAL_FUNCTION_CALL_FIELDS = new Set(['name', 'arguments']);
const MISTRAL_TOOL_FIELDS = new Set(['type', 'function']);
const MISTRAL_FUNCTION_FIELDS = new Set(['name', 'description', 'parameters', 'strict']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pickAllowed = (source: object, allowed: ReadonlySet<string>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key)) out[key] = value;
  }
  return out;
};

const narrowChild = (parent: Record<string, unknown>, key: string, allowed: ReadonlySet<string>): Record<string, unknown> => {
  const child = parent[key];
  return isRecord(child) ? { ...parent, [key]: pickAllowed(child, allowed) } : parent;
};

const narrowMistralToolCall = (toolCall: unknown): unknown =>
  isRecord(toolCall) ? narrowChild(pickAllowed(toolCall, MISTRAL_TOOL_CALL_FIELDS), 'function', MISTRAL_FUNCTION_CALL_FIELDS) : toolCall;

const narrowMistralMessage = <TText extends TextValue>(message: OpenAIChatCompletionsMessageEx<TText>): OpenAIChatCompletionsMessageEx<TText> => {
  const allowed = MISTRAL_MESSAGE_FIELDS_BY_ROLE[message.role];
  if (allowed === undefined) return message;
  const narrowed = pickAllowed(message, allowed);
  if (message.role === 'assistant' && Array.isArray(narrowed.tool_calls)) {
    narrowed.tool_calls = narrowed.tool_calls.map(narrowMistralToolCall);
  }
  return { ...narrowed, role: message.role } as OpenAIChatCompletionsMessageEx<TText>;
};

const narrowMistralTool = (tool: unknown): unknown =>
  isRecord(tool) ? narrowChild(pickAllowed(tool, MISTRAL_TOOL_FIELDS), 'function', MISTRAL_FUNCTION_FIELDS) : tool;

export const normalizeVendorMistralOutbound = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
): OpenAIChatCompletionsPayloadEx<TText> => {
  const narrowed = pickAllowed(payload, MISTRAL_REQUEST_FIELDS);
  if (narrowed.max_tokens === undefined && payload.max_completion_tokens !== undefined) {
    narrowed.max_tokens = payload.max_completion_tokens;
  }
  const messages = payload.messages.map(narrowMistralMessage);
  if (Array.isArray(narrowed.tools)) narrowed.tools = narrowed.tools.map(narrowMistralTool);
  if (isRecord(payload.stream_options)) {
    const kept = pickAllowed(payload.stream_options, MISTRAL_STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) narrowed.stream_options = kept;
  }
  return {
    ...narrowed,
    messages,
  };
};
