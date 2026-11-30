import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

// Mistral validates requests strictly (pydantic `extra=forbid`) and spells the
// output token cap `max_tokens`.
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
// ChatCompletionRequest:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
// `metadata` is omitted intentionally so Floway never forwards client session/device
// metadata to Mistral.
const REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'safe_prompt',
]);

// Mistral's chat completion API accepts `stream_options.include_usage` while
// rejecting non-standard keys such as `continuous_usage_stats`.
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
const STREAM_OPTIONS_FIELDS = new Set(['include_usage']);

// SystemMessage:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/systemmessage.py
const SYSTEM_MESSAGE_FIELDS = new Set(['role', 'content']);
// UserMessage:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/usermessage.py
const USER_MESSAGE_FIELDS = new Set(['role', 'content']);
// AssistantMessage:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/assistantmessage.py
const ASSISTANT_MESSAGE_FIELDS = new Set(['role', 'content', 'tool_calls', 'prefix']);
// ToolMessage:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/toolmessage.py
const TOOL_MESSAGE_FIELDS = new Set(['role', 'content', 'tool_call_id', 'name']);
// ToolCall:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/toolcall.py
const TOOL_CALL_FIELDS = new Set(['id', 'type', 'function', 'index']);
// FunctionCall:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/functioncall.py
const FUNCTION_CALL_FIELDS = new Set(['name', 'arguments']);
// Tool:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/tool.py
const TOOL_FIELDS = new Set(['type', 'function']);
// Function:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/function.py
const FUNCTION_FIELDS = new Set(['name', 'description', 'parameters', 'strict']);

const MESSAGE_FIELDS_BY_ROLE = new Map<string, ReadonlySet<string>>([
  ['system', SYSTEM_MESSAGE_FIELDS],
  ['user', USER_MESSAGE_FIELDS],
  ['assistant', ASSISTANT_MESSAGE_FIELDS],
  ['tool', TOOL_MESSAGE_FIELDS],
]);

const copyAllowedFields = (target: object, source: object, allowed: ReadonlySet<string>): void => {
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key)) Reflect.set(target, key, value);
  }
};

const pickObject = (source: JsonObject, allowed: ReadonlySet<string>): JsonObject => {
  const out: JsonObject = {};
  copyAllowedFields(out, source, allowed);
  return out;
};

const narrowChild = (parent: JsonObject, key: string, allowed: ReadonlySet<string>): JsonObject => {
  const child = parent[key];
  return isJsonObject(child) ? { ...parent, [key]: pickObject(child, allowed) } : parent;
};

const narrowToolCall = (toolCall: unknown): unknown =>
  isJsonObject(toolCall) ? narrowChild(pickObject(toolCall, TOOL_CALL_FIELDS), 'function', FUNCTION_CALL_FIELDS) : toolCall;

const narrowMessage = (message: unknown): unknown => {
  if (!isJsonObject(message) || typeof message.role !== 'string') return message;
  const allowed = MESSAGE_FIELDS_BY_ROLE.get(message.role);
  if (allowed === undefined) return message;
  const narrowed = pickObject(message, allowed);
  if (message.role === 'assistant' && Array.isArray(narrowed.tool_calls)) {
    narrowed.tool_calls = narrowed.tool_calls.map(narrowToolCall);
  }
  return narrowed;
};

const narrowTool = (tool: unknown): unknown =>
  isJsonObject(tool) ? narrowChild(pickObject(tool, TOOL_FIELDS), 'function', FUNCTION_FIELDS) : tool;

const narrowPayload = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const out: OpenAIChatCompletionsPayloadEx = { model: payload.model, messages: payload.messages };
  copyAllowedFields(out, payload, REQUEST_FIELDS);

  if (out.max_tokens === undefined && payload.max_completion_tokens !== undefined) {
    out.max_tokens = payload.max_completion_tokens;
  }
  if (Array.isArray(payload.messages)) {
    Reflect.set(out, 'messages', payload.messages.map(narrowMessage));
  }
  if (Array.isArray(payload.tools)) {
    Reflect.set(out, 'tools', payload.tools.map(narrowTool));
  }
  const streamOptions: unknown = payload.stream_options;
  if (isJsonObject(streamOptions)) {
    const kept = pickObject(streamOptions, STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) Reflect.set(out, 'stream_options', kept);
  }
  return out;
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const normalizeMistral = space.defineStage({
  name: 'copilot.openaiChatCompletions.normalizeMistral',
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
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    if (!facts.model.enabledFlags.includes('vendor-mistral')) return await scope.next(facts);
    return await scope.next({ ...facts, payload: narrowPayload(facts.payload) });
  },
});
