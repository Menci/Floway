import type { ModelCandidate } from '../../../../models/resolution.ts';
import { applyOpenAIChatCompletionsRoleCompatibility } from '../../common/lib/role-compatibility.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantDeltaEx,
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsReasoningItemEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type { FlagId } from '@floway-dev/upstream';

export const openaiChatCompletionsTargetPicker = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
]);

export const applyOpenAIChatCompletionsAliasRules = (
  payload: OpenAIChatCompletionsPayloadEx,
  rules: AliasRules,
): OpenAIChatCompletionsPayloadEx => {
  const effort = rules.reasoning?.effort;
  if (effort === undefined && rules.verbosity === undefined && rules.serviceTier === undefined) {
    return payload;
  }
  return {
    ...payload,
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    ...(rules.verbosity !== undefined ? { verbosity: rules.verbosity } : {}),
    ...(rules.serviceTier !== undefined ? { service_tier: rules.serviceTier } : {}),
  };
};

// OpenAI Chat Completions streaming emits the final usage chunk only when
// `stream_options.include_usage` is enabled. Force it on upstream so usage
// metering and non-streaming collection always observe token counts; client
// delivery visibility is governed by `delivery.includeUsageChunk`.
// https://platform.openai.com/docs/api-reference/chat/create
export const includeUsageStreamOptions = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => ({
  ...payload,
  stream_options: payload.stream_options
    ? { ...payload.stream_options, include_usage: true }
    : { include_usage: true },
});

const hasForcedToolChoice = (payload: OpenAIChatCompletionsPayloadEx): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

// Sets the canonical no-reasoning sentinel `reasoning_effort: 'none'` for
// upstreams where forced `tool_choice` and enabled reasoning do not compose.
// Downstream vendor normalizers translate that sentinel into vendor wire form.
export const disableReasoningOnForcedToolChoice = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('disable-reasoning-on-forced-tool-choice')) return payload;
  if (!hasForcedToolChoice(payload)) return payload;
  return { ...payload, reasoning_effort: 'none' };
};

export const normalizeEmptyToolsToolChoice = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return { ...payload, tool_choice: 'none' };
};

export const stripPromptCacheKey = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('strip-prompt-cache-key')) return payload;
  if (payload.prompt_cache_key === undefined) return payload;
  const { prompt_cache_key: _stripped, ...rest } = payload;
  return rest;
};

// --- DeepSeek wire-dialect normalizer (`vendor-deepseek`) ---
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi

const synthesizeDeepSeekReasoningFromItems = (
  items: readonly OpenAIChatCompletionsReasoningItemEx[] | null | undefined,
): string | undefined => {
  if (!items?.length) return undefined;
  const parts = items.flatMap(item => item.summary?.map(s => s.text) ?? []);
  return parts.length > 0 ? parts.join('') : undefined;
};

const rewriteDeepSeekOutboundMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const {
    reasoning_text: reasoningText,
    reasoning_opaque: _opaque,
    reasoning_items: reasoningItems,
    ...rest
  } = message as OpenAIChatCompletionsAssistantMessageEx;
  const text = typeof reasoningText === 'string'
    ? reasoningText
    : synthesizeDeepSeekReasoningFromItems(reasoningItems as readonly OpenAIChatCompletionsReasoningItemEx[] | null | undefined);
  if (text === undefined) return rest as OpenAIChatCompletionsMessage;
  return { ...rest, reasoning_content: text } as OpenAIChatCompletionsMessage;
};

export const normalizeVendorDeepSeekRequest = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('vendor-deepseek')) return payload;
  const withDisable = payload.reasoning_effort === 'none'
    ? (() => {
        const { reasoning_effort: _stripped, ...rest } = payload;
        return { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx;
      })()
    : payload;
  const withResponseFormat = withDisable.response_format?.type === 'json_schema'
    ? { ...withDisable, response_format: { type: 'json_object' as const } }
    : withDisable;
  return {
    ...withResponseFormat,
    messages: withResponseFormat.messages.map(rewriteDeepSeekOutboundMessage),
  };
};

export const normalizeVendorDeepSeekEvent = (
  chunk: OpenAIChatCompletionsStreamEvent,
): OpenAIChatCompletionsStreamEvent => {
  let changed = false;
  const choices = chunk.choices.map(choice => {
    const delta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx;
    if (typeof delta.reasoning_content !== 'string') return choice;

    const { reasoning_content: reasoningContent, ...rest } = delta;
    changed = true;
    return {
      ...choice,
      delta: {
        ...rest,
        ...(delta.reasoning_text === undefined ? { reasoning_text: reasoningContent } : {}),
      },
    };
  });
  return changed ? { ...chunk, choices } : chunk;
};

// --- Qwen wire-dialect normalizer (`vendor-qwen`) ---
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking

export const normalizeVendorQwenRequest = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('vendor-qwen')) return payload;
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx;
};

// --- Mistral wire-dialect normalizer (`vendor-mistral`) ---
// Mistral validates request bodies with pydantic `extra=forbid` and rejects
// undeclared keys with 422 `extra_forbidden`.
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py

const MISTRAL_REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'safe_prompt',
]);

// Accepted by the server even though omitted from the Python SDK model.
const MISTRAL_STREAM_OPTIONS_FIELDS = new Set(['include_usage']);
const MISTRAL_SYSTEM_MESSAGE_FIELDS = new Set(['role', 'content']);
const MISTRAL_USER_MESSAGE_FIELDS = new Set(['role', 'content']);
const MISTRAL_ASSISTANT_MESSAGE_FIELDS = new Set(['role', 'content', 'tool_calls', 'prefix']);
const MISTRAL_TOOL_MESSAGE_FIELDS = new Set(['role', 'content', 'tool_call_id', 'name']);
const MISTRAL_TOOL_CALL_FIELDS = new Set(['id', 'type', 'function', 'index']);
const MISTRAL_FUNCTION_CALL_FIELDS = new Set(['name', 'arguments']);
const MISTRAL_TOOL_FIELDS = new Set(['type', 'function']);
const MISTRAL_FUNCTION_FIELDS = new Set(['name', 'description', 'parameters', 'strict']);

const MISTRAL_MESSAGE_FIELDS_BY_ROLE: Readonly<Record<string, ReadonlySet<string>>> = {
  system: MISTRAL_SYSTEM_MESSAGE_FIELDS,
  user: MISTRAL_USER_MESSAGE_FIELDS,
  assistant: MISTRAL_ASSISTANT_MESSAGE_FIELDS,
  tool: MISTRAL_TOOL_MESSAGE_FIELDS,
};

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pickFields = (source: Dict, allowed: ReadonlySet<string>): Dict => {
  const out: Dict = {};
  for (const key of Object.keys(source)) {
    if (allowed.has(key)) out[key] = source[key];
  }
  return out;
};

const narrowChild = (parent: Dict, key: string, allowed: ReadonlySet<string>): Dict => {
  const child = parent[key];
  return isDict(child) ? { ...parent, [key]: pickFields(child, allowed) } : parent;
};

const narrowMistralToolCall = (toolCall: unknown): unknown =>
  isDict(toolCall) ? narrowChild(pickFields(toolCall, MISTRAL_TOOL_CALL_FIELDS), 'function', MISTRAL_FUNCTION_CALL_FIELDS) : toolCall;

const narrowMistralMessage = (message: unknown): unknown => {
  if (!isDict(message) || typeof message.role !== 'string') return message;
  const allowed = MISTRAL_MESSAGE_FIELDS_BY_ROLE[message.role];
  if (allowed === undefined) return message;
  const narrowed = pickFields(message, allowed);
  if (message.role === 'assistant' && Array.isArray(narrowed.tool_calls)) {
    narrowed.tool_calls = narrowed.tool_calls.map(narrowMistralToolCall);
  }
  return narrowed;
};

const narrowMistralTool = (tool: unknown): unknown =>
  isDict(tool) ? narrowChild(pickFields(tool, MISTRAL_TOOL_FIELDS), 'function', MISTRAL_FUNCTION_FIELDS) : tool;

export const normalizeVendorMistralRequest = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  if (!enabledFlags.includes('vendor-mistral')) return payload;
  const source = payload as unknown as Dict;
  const narrowed = pickFields(source, MISTRAL_REQUEST_FIELDS);
  if (narrowed.max_tokens === undefined && source.max_completion_tokens !== undefined) {
    narrowed.max_tokens = source.max_completion_tokens;
  }
  if (Array.isArray(narrowed.messages)) {
    narrowed.messages = narrowed.messages.map(narrowMistralMessage);
  }
  if (Array.isArray(narrowed.tools)) {
    narrowed.tools = narrowed.tools.map(narrowMistralTool);
  }
  const streamOptions = source.stream_options;
  if (isDict(streamOptions)) {
    const kept = pickFields(streamOptions, MISTRAL_STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) narrowed.stream_options = kept;
  }
  return narrowed as unknown as OpenAIChatCompletionsPayloadEx;
};

export const shapeOpenAIChatCompletionsRequest = (
  payload: OpenAIChatCompletionsPayloadEx,
  candidate: ModelCandidate,
): OpenAIChatCompletionsPayloadEx => {
  const flags = candidate.model.enabledFlags;
  let next: OpenAIChatCompletionsPayloadEx = { ...payload, model: candidate.model.id };
  if (candidate.rules !== undefined) {
    next = applyOpenAIChatCompletionsAliasRules(next, candidate.rules);
  }
  next = includeUsageStreamOptions(next);
  next = disableReasoningOnForcedToolChoice(next, flags);
  next = normalizeEmptyToolsToolChoice(next, flags);
  next = applyOpenAIChatCompletionsRoleCompatibility(next, flags);
  next = stripPromptCacheKey(next, flags);
  next = normalizeVendorDeepSeekRequest(next, flags);
  next = normalizeVendorQwenRequest(next, flags);
  next = normalizeVendorMistralRequest(next, flags);
  return next;
};
