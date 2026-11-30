import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessage,
  OpenAIChatCompletionsFunctionDefinition,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsTool,
  OpenAIChatCompletionsToolCall,
  OpenAIChatCompletionsToolMessage,
} from '@floway-dev/protocols/openai-chat-completions';

type MistralExtraRequestFields = {
  random_seed?: unknown;
  min_tokens?: unknown;
  repetition_penalty?: unknown;
  top_k?: unknown;
  prompt_logprobs?: unknown;
  top_prompt_logprobs?: unknown;
  prompt_mode?: unknown;
  guardrails?: unknown;
  safe_prompt?: unknown;
};

type MistralChatPayload = OpenAIChatCompletionsPayloadEx & MistralExtraRequestFields;
type MistralAssistantMessage = OpenAIChatCompletionsAssistantMessage & { prefix?: unknown };
type MistralToolMessage = OpenAIChatCompletionsToolMessage & { name?: unknown };
type MistralFunctionToolCall = Extract<OpenAIChatCompletionsToolCall, { type: 'function' }> & { index?: unknown };

const mapArray = <T>(value: T[] | undefined, map: (item: T) => T): T[] | undefined =>
  Array.isArray(value) ? value.map(map) : value;

const isPlainObject = (value: unknown): boolean => isJsonObject(value);

const mapObject = <T extends object>(value: T, map: (item: T) => T): T =>
  isJsonObject(value) ? map(value) : value;

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/toolcall.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/functioncall.py
const mistralToolCall = (call: OpenAIChatCompletionsToolCall): OpenAIChatCompletionsToolCall => {
  if (!isJsonObject(call) || call.type !== 'function') return call;
  const extended: MistralFunctionToolCall = call;
  const narrowed: MistralFunctionToolCall = {
    id: extended.id,
    type: 'function',
    function: mapObject(extended.function, fn => ({
      name: fn.name,
      arguments: fn.arguments,
    })),
    ...(extended.index !== undefined && { index: extended.index }),
  };
  return narrowed;
};

// https://github.com/mistralai/client-python/tree/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models
const mistralMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (!isJsonObject(message)) return message;
  switch (message.role) {
  case 'system':
    return { role: 'system', content: message.content };
  case 'user':
    return { role: 'user', content: message.content };
  case 'assistant': {
    const extended: MistralAssistantMessage = message;
    const toolCalls = mapArray(extended.tool_calls, mistralToolCall);
    const narrowed: MistralAssistantMessage = {
      role: 'assistant',
      ...(extended.content !== undefined && { content: extended.content }),
      ...(toolCalls !== undefined && { tool_calls: toolCalls }),
      ...(extended.prefix !== undefined && { prefix: extended.prefix }),
    };
    return narrowed;
  }
  case 'tool': {
    const extended: MistralToolMessage = message;
    const narrowed: MistralToolMessage = {
      role: 'tool',
      content: extended.content,
      tool_call_id: extended.tool_call_id,
      ...(extended.name !== undefined && { name: extended.name }),
    };
    return narrowed;
  }
  default:
    return message;
  }
};

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/tool.py
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/function.py
const mistralFunctionDefinition = (fn: OpenAIChatCompletionsFunctionDefinition): OpenAIChatCompletionsFunctionDefinition => ({
  name: fn.name,
  ...(fn.description !== undefined && { description: fn.description }),
  ...(fn.parameters !== undefined && { parameters: fn.parameters }),
  ...(fn.strict !== undefined && { strict: fn.strict }),
});

const mistralTool = (tool: OpenAIChatCompletionsTool): OpenAIChatCompletionsTool =>
  isJsonObject(tool) && tool.type === 'function'
    ? { type: 'function', function: mapObject(tool.function, mistralFunctionDefinition) }
    : tool;

// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
export const mistralChatRequest = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const source: MistralChatPayload = payload;
  const maxTokens = source.max_tokens !== undefined ? source.max_tokens : source.max_completion_tokens;
  const tools = mapArray(source.tools, mistralTool);
  // Mistral's Python SDK schema omits `stream_options`, while the chat completions API accepts `stream_options.include_usage`.
  // https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
  const includeUsage = source.stream_options != null && isPlainObject(source.stream_options)
    ? source.stream_options.include_usage
    : undefined;
  const narrowed: MistralChatPayload = {
    model: source.model,
    messages: Array.isArray(source.messages) ? source.messages.map(mistralMessage) : source.messages,
    ...(source.temperature !== undefined && { temperature: source.temperature }),
    ...(source.top_p !== undefined && { top_p: source.top_p }),
    ...(maxTokens !== undefined && { max_tokens: maxTokens }),
    ...(source.stream !== undefined && { stream: source.stream }),
    ...(source.stop !== undefined && { stop: source.stop }),
    ...(source.random_seed !== undefined && { random_seed: source.random_seed }),
    ...(source.response_format !== undefined && { response_format: source.response_format }),
    ...(tools !== undefined && { tools }),
    ...(source.tool_choice !== undefined && { tool_choice: source.tool_choice }),
    ...(source.presence_penalty !== undefined && { presence_penalty: source.presence_penalty }),
    ...(source.frequency_penalty !== undefined && { frequency_penalty: source.frequency_penalty }),
    ...(source.min_tokens !== undefined && { min_tokens: source.min_tokens }),
    ...(source.repetition_penalty !== undefined && { repetition_penalty: source.repetition_penalty }),
    ...(source.top_k !== undefined && { top_k: source.top_k }),
    ...(source.logprobs !== undefined && { logprobs: source.logprobs }),
    ...(source.top_logprobs !== undefined && { top_logprobs: source.top_logprobs }),
    ...(source.prompt_logprobs !== undefined && { prompt_logprobs: source.prompt_logprobs }),
    ...(source.top_prompt_logprobs !== undefined && { top_prompt_logprobs: source.top_prompt_logprobs }),
    ...(source.n !== undefined && { n: source.n }),
    ...(source.prediction !== undefined && { prediction: source.prediction }),
    ...(source.parallel_tool_calls !== undefined && { parallel_tool_calls: source.parallel_tool_calls }),
    ...(source.reasoning_effort !== undefined && { reasoning_effort: source.reasoning_effort }),
    ...(source.prompt_mode !== undefined && { prompt_mode: source.prompt_mode }),
    ...(source.guardrails !== undefined && { guardrails: source.guardrails }),
    ...(source.prompt_cache_key !== undefined && { prompt_cache_key: source.prompt_cache_key }),
    ...(source.service_tier !== undefined && { service_tier: source.service_tier }),
    ...(source.safe_prompt !== undefined && { safe_prompt: source.safe_prompt }),
    ...(includeUsage !== undefined && { stream_options: { include_usage: includeUsage } }),
  };
  return narrowed;
};
