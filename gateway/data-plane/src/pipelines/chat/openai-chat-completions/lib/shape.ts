import { chatTargetPicker } from '../../common/index.ts';
import { isJsonObject, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamOptionsEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const openaiChatCompletionsTargetPicker = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
], 'openaiChatCompletionsTargetProtocol');

// ── Target request shaping (shared by native and translated requests) ─────────

export const shapeOpenAIChatCompletionsRequestPayload = <TText extends TextValue = string>(
  sourcePayload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  // Always enable `stream_options.include_usage: true` upstream so billing and
  // non-streaming reassembly receive usage frames; `encode-protocol-response`
  // strips the usage-only chunk if the client did not request it.
  // https://platform.openai.com/docs/api-reference/chat/create
  // vLLM/SGLang cumulative usage extension (`continuous_usage_stats`):
  // https://github.com/vllm-project/vllm/blob/d5f0a6e829faa69d1db289bf62b14dae136c02b2/vllm/entrypoints/generate/base/protocol.py#L241-L243
  const streamOptions: OpenAIChatCompletionsStreamOptionsEx = {
    ...(sourcePayload.stream_options ?? {}),
    include_usage: true,
    ...(options.openaiChatCompletionsContinuousUsageStats ? { continuous_usage_stats: true } : {}),
  };
  let next: OpenAIChatCompletionsPayloadEx<TText> = {
    ...sourcePayload,
    stream_options: streamOptions,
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

// ── Target role compatibility & protocol-specific outbound shaping ────────────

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

// Downgrades `response_format: { type: "json_schema" }` to `{ type: "json_object" }`
// for upstreams without native structured-output support (such as DeepSeek, which
// also requires the prompt to mention JSON when `json_object` is requested).
// https://api-docs.deepseek.com/guides/json_mode
export const applyOpenAIChatJsonSchemaFallback = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsJsonSchemaFallback !== 'downgrade-json-object') return payload;
  if (payload.response_format?.type !== 'json_schema') return payload;
  const jsonSchema = payload.response_format.json_schema;
  const schema = isJsonObject(jsonSchema) && isJsonObject(jsonSchema.schema) ? jsonSchema.schema : undefined;
  const instruction = schema !== undefined
    ? `Respond with a valid JSON object conforming to this JSON Schema:\n\`\`\`json\n${JSON.stringify(schema)}\n\`\`\``
    : 'Respond with a valid JSON object.';
  return {
    ...payload,
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: instruction as TText }, ...payload.messages],
  };
};

// Rewrites `reasoning_effort: "none"` to vendor-specific disable-thinking fields:
// - DeepSeek: `thinking: { type: "disabled" }`
//   https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// - Alibaba Cloud Model Studio / Qwen / vLLM: `enable_thinking: false`
//   https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const applyOpenAIChatDisableThinkingStyle = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (payload.reasoning_effort !== 'none') return payload;
  switch (options.openaiChatCompletionsDisableThinkingStyle) {
  case 'effort-none':
    return payload;
  case 'deepseek-thinking-disabled': {
    const { reasoning_effort: _stripped, ...rest } = payload;
    return { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx<TText>;
  }
  case 'qwen-enable-thinking-false': {
    const { reasoning_effort: _stripped, ...rest } = payload;
    return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx<TText>;
  }
  }
};

// Maps `max_completion_tokens` onto legacy `max_tokens` for compatible engines
// that reject or ignore OpenAI's newer parameter name.
// https://platform.openai.com/docs/api-reference/chat/create
export const applyOpenAIChatMaxTokensParam = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsMaxTokensParam !== 'max_tokens') return payload;
  if (payload.max_completion_tokens === undefined) return payload;
  const { max_completion_tokens, ...rest } = payload;
  return {
    ...rest,
    ...(rest.max_tokens === undefined ? { max_tokens: max_completion_tokens } : {}),
  };
};

// Mistral strict field allowlist (pydantic `extra=forbid`):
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

const pickAllowed = (source: object, allowed: ReadonlySet<string>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key)) out[key] = value;
  }
  return out;
};

const narrowChild = (parent: Record<string, unknown>, key: string, allowed: ReadonlySet<string>): Record<string, unknown> => {
  const child = parent[key];
  return isJsonObject(child) ? { ...parent, [key]: pickAllowed(child, allowed) } : parent;
};

const narrowMistralToolCall = (toolCall: unknown): unknown =>
  isJsonObject(toolCall) ? narrowChild(pickAllowed(toolCall, MISTRAL_TOOL_CALL_FIELDS), 'function', MISTRAL_FUNCTION_CALL_FIELDS) : toolCall;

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
  isJsonObject(tool) ? narrowChild(pickAllowed(tool, MISTRAL_TOOL_FIELDS), 'function', MISTRAL_FUNCTION_FIELDS) : tool;

export const applyOpenAIChatStrictFieldWhitelist = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsStrictFieldWhitelist !== 'mistral') return payload;
  const narrowed = pickAllowed(payload, MISTRAL_REQUEST_FIELDS);
  const messages = payload.messages.map(narrowMistralMessage);
  if (Array.isArray(narrowed.tools)) narrowed.tools = narrowed.tools.map(narrowMistralTool);
  if (isJsonObject(payload.stream_options)) {
    const kept = pickAllowed(payload.stream_options, MISTRAL_STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) narrowed.stream_options = kept;
  }
  return {
    ...narrowed,
    messages,
  };
};
