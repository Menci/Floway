import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamOptionsEx,
  OpenAIChatCompletionsTool,
  OpenAIChatCompletionsToolCall,
} from '@floway-dev/protocols/openai-chat-completions';

// ChatCompletionRequest:
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
// `metadata` is deliberately excluded so client device/session identifiers
// carried by translation are not forwarded to Mistral.
const REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'safe_prompt',
]);

// Mistral accepts `include_usage` and rejects `continuous_usage_stats`.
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

const hasOnlyAllowedKeys = (source: object, allowed: ReadonlySet<string>): boolean =>
  Object.keys(source).every(key => allowed.has(key));

const filteredEntries = (source: object, allowed: ReadonlySet<string>) => {
  const entries = Object.entries(source);
  const kept = entries.filter(([key]) => allowed.has(key));
  return kept.length === entries.length ? undefined : kept;
};

const mapChanged = <T>(items: T[], narrow: (item: T) => T): T[] => {
  const narrowed = items.map(narrow);
  return narrowed.some((item, index) => item !== items[index]) ? narrowed : items;
};

const narrowToolCall = (toolCall: OpenAIChatCompletionsToolCall): OpenAIChatCompletionsToolCall => {
  if (toolCall.type !== 'function') return toolCall;
  const fn = hasOnlyAllowedKeys(toolCall.function, FUNCTION_CALL_FIELDS)
    ? toolCall.function
    : { name: toolCall.function.name, arguments: toolCall.function.arguments };
  if (fn === toolCall.function && hasOnlyAllowedKeys(toolCall, TOOL_CALL_FIELDS)) return toolCall;
  const wire: typeof toolCall & { index?: unknown } = toolCall;
  const narrowed = {
    id: toolCall.id,
    type: 'function' as const,
    function: fn,
    ...(wire.index !== undefined ? { index: wire.index } : {}),
  };
  return narrowed;
};

const narrowMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  switch (message.role) {
  case 'system':
    return hasOnlyAllowedKeys(message, SYSTEM_MESSAGE_FIELDS)
      ? message
      : { role: 'system', content: message.content };
  case 'user':
    return hasOnlyAllowedKeys(message, USER_MESSAGE_FIELDS)
      ? message
      : { role: 'user', content: message.content };
  case 'assistant': {
    const toolCalls = Array.isArray(message.tool_calls) ? mapChanged(message.tool_calls, narrowToolCall) : message.tool_calls;
    if (toolCalls === message.tool_calls && hasOnlyAllowedKeys(message, ASSISTANT_MESSAGE_FIELDS)) return message;
    const wire: typeof message & { prefix?: unknown } = message;
    const narrowed = {
      role: 'assistant' as const,
      ...(message.content !== undefined ? { content: message.content } : {}),
      ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
      ...(wire.prefix !== undefined ? { prefix: wire.prefix } : {}),
    };
    return narrowed;
  }
  case 'tool': {
    if (hasOnlyAllowedKeys(message, TOOL_MESSAGE_FIELDS)) return message;
    const wire: typeof message & { name?: unknown } = message;
    const narrowed = {
      role: 'tool' as const,
      content: message.content,
      tool_call_id: message.tool_call_id,
      ...(wire.name !== undefined ? { name: wire.name } : {}),
    };
    return narrowed;
  }
  default:
    return message;
  }
};

const narrowTool = (tool: OpenAIChatCompletionsTool): OpenAIChatCompletionsTool => {
  if (tool.type !== 'function') return tool;
  const fn = hasOnlyAllowedKeys(tool.function, FUNCTION_FIELDS)
    ? tool.function
    : {
        name: tool.function.name,
        ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
        ...(tool.function.parameters !== undefined ? { parameters: tool.function.parameters } : {}),
        ...(tool.function.strict !== undefined ? { strict: tool.function.strict } : {}),
      };
  if (fn === tool.function && hasOnlyAllowedKeys(tool, TOOL_FIELDS)) return tool;
  return { type: 'function', function: fn };
};

export const toMistralChatCompletions = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const kept = filteredEntries(payload, REQUEST_FIELDS);
  let narrowed: OpenAIChatCompletionsPayloadEx = kept === undefined
    ? payload
    : { ...Object.fromEntries(kept), model: payload.model, messages: payload.messages };
  if (narrowed.max_tokens === undefined && payload.max_completion_tokens !== undefined) {
    narrowed = { ...narrowed, max_tokens: payload.max_completion_tokens };
  }
  const messages = mapChanged(narrowed.messages, narrowMessage);
  if (messages !== narrowed.messages) narrowed = { ...narrowed, messages };
  if (Array.isArray(narrowed.tools)) {
    const tools = mapChanged(narrowed.tools, narrowTool);
    if (tools !== narrowed.tools) narrowed = { ...narrowed, tools };
  }
  if (isJsonObject(payload.stream_options)) {
    const keptStreamOptions = filteredEntries(payload.stream_options, STREAM_OPTIONS_FIELDS);
    const streamOptions: OpenAIChatCompletionsStreamOptionsEx = keptStreamOptions === undefined
      ? payload.stream_options
      : Object.fromEntries(keptStreamOptions);
    if (Object.keys(streamOptions).length > 0) narrowed = { ...narrowed, stream_options: streamOptions };
  }
  return narrowed;
};
