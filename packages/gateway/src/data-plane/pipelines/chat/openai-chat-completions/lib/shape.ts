import { chatTargetPicker } from '../../common/index.ts';
import type {
  OpenAIChatCompletionsAssistantDeltaEx,
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayload,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsReasoningItemEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
  type FlagId,
} from '@floway-dev/upstream';

export const openaiChatCompletionsTarget = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
]);

// ── Body request shaping (shared by native and translated requests) ───────────

const hasForcedToolChoice = (payload: OpenAIChatCompletionsPayloadEx): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const shapeOpenAIChatCompletionsBodyPayload = (
  sourcePayload: OpenAIChatCompletionsPayloadEx,
  modelId: string,
  flags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  // Always enable `stream_options.include_usage: true` upstream so billing and
  // non-streaming reassembly receive usage frames; `encode-http` strips the
  // usage-only chunk if the client did not request it.
  // https://platform.openai.com/docs/api-reference/chat/create
  let next: OpenAIChatCompletionsPayloadEx = {
    ...sourcePayload,
    model: modelId,
    stream_options: sourcePayload.stream_options
      ? { ...sourcePayload.stream_options, include_usage: true }
      : { include_usage: true },
  };

  if (hasFlag(flags, 'disable-reasoning-on-forced-tool-choice') && hasForcedToolChoice(next)) {
    next = { ...next, reasoning_effort: 'none' };
  }

  if (hasFlag(flags, 'empty-tools-tool-choice-none') && Array.isArray(next.tools) && next.tools.length === 0) {
    next = { ...next, tool_choice: 'none' };
  }

  if (hasFlag(flags, 'strip-prompt-cache-key') && next.prompt_cache_key !== undefined) {
    const { prompt_cache_key: _stripped, ...rest } = next;
    next = rest;
  }

  return next;
};

// ── Egress role compatibility & vendor dialect normalizers ────────────────────

export const applyOpenAIChatRoleCompatibility = (
  payload: OpenAIChatCompletionsPayloadEx,
  flags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  const rewriteSystemToDeveloper = hasFlag(flags, 'rewrite-system-to-developer');
  const rewriteDeveloperToSystem = hasFlag(flags, 'rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = hasFlag(flags, 'rewrite-mid-conv-system-to-user');
  if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) return payload;

  let crossedLeadingSystemRun = false;
  return {
    ...payload,
    messages: payload.messages.map(message => {
      let mapped: OpenAIChatCompletionsMessage = message;
      if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
      if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
      if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
      if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
        mapped = { ...mapped, role: 'user' };
      }
      return mapped;
    }),
  };
};

// DeepSeek normalizer:
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi
const synthesizeReasoningFromItems = (
  items: OpenAIChatCompletionsReasoningItemEx[] | null | undefined,
): string | undefined => {
  if (!items?.length) return undefined;
  const parts = items.flatMap(item => item.summary?.map(summary => summary.text) ?? []);
  return parts.length > 0 ? parts.join('') : undefined;
};

const rewriteDeepSeekOutboundMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const { reasoning_text, reasoning_opaque: _opaque, reasoning_items, ...rest } = message as OpenAIChatCompletionsAssistantMessageEx;
  const text = typeof reasoning_text === 'string'
    ? reasoning_text
    : synthesizeReasoningFromItems(reasoning_items as OpenAIChatCompletionsReasoningItemEx[] | null | undefined);
  if (text === undefined) return rest as OpenAIChatCompletionsMessage;
  return { ...rest, reasoning_content: text } as OpenAIChatCompletionsMessage;
};

export const normalizeVendorDeepSeekOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  let next = payload;
  if (next.reasoning_effort === 'none') {
    const { reasoning_effort: _stripped, ...rest } = next;
    next = { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx;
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
export const normalizeVendorQwenOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx;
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

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pickAllowed = (source: Dict, allowed: ReadonlySet<string>): Dict => {
  const out: Dict = {};
  for (const key of Object.keys(source)) {
    if (allowed.has(key)) out[key] = source[key];
  }
  return out;
};

const narrowChild = (parent: Dict, key: string, allowed: ReadonlySet<string>): Dict => {
  const child = parent[key];
  return isDict(child) ? { ...parent, [key]: pickAllowed(child, allowed) } : parent;
};

const narrowMistralToolCall = (toolCall: unknown): unknown =>
  isDict(toolCall) ? narrowChild(pickAllowed(toolCall, MISTRAL_TOOL_CALL_FIELDS), 'function', MISTRAL_FUNCTION_CALL_FIELDS) : toolCall;

const narrowMistralMessage = (message: unknown): unknown => {
  if (!isDict(message) || typeof message.role !== 'string') return message;
  const allowed = MISTRAL_MESSAGE_FIELDS_BY_ROLE[message.role];
  if (allowed === undefined) return message;
  const narrowed = pickAllowed(message, allowed);
  if (message.role === 'assistant' && Array.isArray(narrowed.tool_calls)) {
    narrowed.tool_calls = narrowed.tool_calls.map(narrowMistralToolCall);
  }
  return narrowed;
};

const narrowMistralTool = (tool: unknown): unknown =>
  isDict(tool) ? narrowChild(pickAllowed(tool, MISTRAL_TOOL_FIELDS), 'function', MISTRAL_FUNCTION_FIELDS) : tool;

export const normalizeVendorMistralOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  const source = payload as unknown as Dict;
  const narrowed = pickAllowed(source, MISTRAL_REQUEST_FIELDS);
  if (narrowed.max_tokens === undefined && source.max_completion_tokens !== undefined) {
    narrowed.max_tokens = source.max_completion_tokens;
  }
  if (Array.isArray(narrowed.messages)) narrowed.messages = narrowed.messages.map(narrowMistralMessage);
  if (Array.isArray(narrowed.tools)) narrowed.tools = narrowed.tools.map(narrowMistralTool);
  if (isDict(source.stream_options)) {
    const kept = pickAllowed(source.stream_options, MISTRAL_STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) narrowed.stream_options = kept;
  }
  return narrowed as unknown as OpenAIChatCompletionsPayload;
};
