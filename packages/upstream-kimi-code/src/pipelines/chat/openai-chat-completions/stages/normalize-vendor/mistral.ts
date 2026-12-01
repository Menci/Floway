import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessage,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsTool,
  OpenAIChatCompletionsToolCall,
  OpenAIChatCompletionsToolMessage,
} from '@floway-dev/protocols/openai-chat-completions';

// Mistral validates its request body strictly (extra=forbid). Floway also omits
// metadata because translated Claude Code requests can include device and
// session identifiers there.
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
const MISTRAL_EXTRA_REQUEST_FIELDS = new Set([
  'random_seed',
  'min_tokens',
  'repetition_penalty',
  'top_k',
  'prompt_logprobs',
  'top_prompt_logprobs',
  'prompt_mode',
  'guardrails',
  'safe_prompt',
]);

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/toolcall.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/functioncall.py
const narrowToolCall = (call: OpenAIChatCompletionsToolCall): OpenAIChatCompletionsToolCall => {
  if (!isJsonObject(call) || call.type !== 'function') return call;
  const extra: JsonObject = {};
  if ('index' in call && call.index !== undefined) extra.index = call.index;
  const fn = call.function;
  const narrowed: OpenAIChatCompletionsToolCall = {
    id: call.id,
    type: 'function',
    function: isJsonObject(fn)
      ? {
          name: fn.name,
          arguments: fn.arguments,
        }
      : fn,
  };
  return Object.keys(extra).length === 0 ? narrowed : { ...extra, ...narrowed };
};

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/systemmessage.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/usermessage.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/assistantmessage.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/toolmessage.py
const narrowMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (!isJsonObject(message)) return message;
  if (message.role === 'system') return { role: 'system', content: message.content };
  if (message.role === 'user') return { role: 'user', content: message.content };
  if (message.role === 'assistant') {
    const extra: JsonObject = {};
    if ('prefix' in message && message.prefix !== undefined) extra.prefix = message.prefix;
    const narrowed: OpenAIChatCompletionsAssistantMessage = {
      role: 'assistant',
      ...(message.content !== undefined && { content: message.content }),
      ...(message.tool_calls !== undefined && {
        tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.map(narrowToolCall) : message.tool_calls,
      }),
    };
    return Object.keys(extra).length === 0 ? narrowed : { ...extra, ...narrowed };
  }
  if (message.role === 'tool') {
    const extra: JsonObject = {};
    if ('name' in message && message.name !== undefined) extra.name = message.name;
    const narrowed: OpenAIChatCompletionsToolMessage = {
      role: 'tool',
      content: message.content,
      tool_call_id: message.tool_call_id,
    };
    return Object.keys(extra).length === 0 ? narrowed : { ...extra, ...narrowed };
  }
  return message;
};

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/tool.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/function.py
const narrowTool = (tool: OpenAIChatCompletionsTool): OpenAIChatCompletionsTool => {
  if (!isJsonObject(tool) || tool.type !== 'function') return tool;
  const fn = tool.function;
  return {
    type: 'function',
    function: isJsonObject(fn)
      ? {
          name: fn.name,
          ...(fn.description !== undefined && { description: fn.description }),
          ...(fn.parameters !== undefined && { parameters: fn.parameters }),
          ...(fn.strict !== undefined && { strict: fn.strict }),
        }
      : fn,
  };
};

export const mistralChatRequest = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const maxTokens = payload.max_tokens !== undefined ? payload.max_tokens : payload.max_completion_tokens;
  // The endpoint accepts include_usage and rejects continuous_usage_stats.
  // https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
  const streamOptions = typeof payload.stream_options === 'object'
    && payload.stream_options !== null
    && !Array.isArray(payload.stream_options)
    && payload.stream_options.include_usage !== undefined
    ? { include_usage: payload.stream_options.include_usage }
    : undefined;

  const narrowed: OpenAIChatCompletionsPayloadEx = {
    model: payload.model,
    messages: Array.isArray(payload.messages) ? payload.messages.map(narrowMessage) : payload.messages,
    ...(payload.temperature !== undefined && { temperature: payload.temperature }),
    ...(payload.top_p !== undefined && { top_p: payload.top_p }),
    ...(maxTokens !== undefined && { max_tokens: maxTokens }),
    ...(payload.stream !== undefined && { stream: payload.stream }),
    ...(payload.stop !== undefined && { stop: payload.stop }),
    ...(payload.response_format !== undefined && { response_format: payload.response_format }),
    ...(payload.tools !== undefined && {
      tools: Array.isArray(payload.tools) ? payload.tools.map(narrowTool) : payload.tools,
    }),
    ...(payload.tool_choice !== undefined && { tool_choice: payload.tool_choice }),
    ...(payload.presence_penalty !== undefined && { presence_penalty: payload.presence_penalty }),
    ...(payload.frequency_penalty !== undefined && { frequency_penalty: payload.frequency_penalty }),
    ...(payload.logprobs !== undefined && { logprobs: payload.logprobs }),
    ...(payload.top_logprobs !== undefined && { top_logprobs: payload.top_logprobs }),
    ...(payload.n !== undefined && { n: payload.n }),
    ...(payload.prediction !== undefined && { prediction: payload.prediction }),
    ...(payload.parallel_tool_calls !== undefined && { parallel_tool_calls: payload.parallel_tool_calls }),
    ...(payload.reasoning_effort !== undefined && { reasoning_effort: payload.reasoning_effort }),
    ...(payload.prompt_cache_key !== undefined && { prompt_cache_key: payload.prompt_cache_key }),
    ...(payload.service_tier !== undefined && { service_tier: payload.service_tier }),
    ...(streamOptions !== undefined && { stream_options: streamOptions }),
  };

  const extras: JsonObject = {};
  for (const [key, value] of Object.entries(payload)) {
    if (MISTRAL_EXTRA_REQUEST_FIELDS.has(key)) extras[key] = value;
  }
  return Object.keys(extras).length === 0 ? narrowed : { ...extras, ...narrowed };
};
