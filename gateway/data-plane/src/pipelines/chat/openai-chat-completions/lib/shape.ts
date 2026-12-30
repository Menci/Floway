import {
  chatTargetPicker,
  clampMinMaxTokens,
  formatCacheBustMarker,
  joinTextValues,
  prependCacheBustLine,
} from '../../common/index.ts';
import { isJsonObject, isTextValue, isTextValueNonEmpty, concatTextValues, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamOptionsEx,
  OpenAIChatCompletionsUserContentPart,
  OpenAIChatCompletionsUserMessage,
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

export const applyOpenAIChatForceBreakPrefixCache = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (!options.forceBreakPrefixCache) return payload;
  const first = payload.messages[0];
  if (first !== undefined && (first.role === 'system' || first.role === 'developer')) {
    if (isTextValue(first.content)) {
      const updated = {
        ...first,
        content: isTextValueNonEmpty(first.content)
          ? prependCacheBustLine(first.content)
          : formatCacheBustMarker() as TText,
      };
      return { ...payload, messages: [updated, ...payload.messages.slice(1)] };
    }
    if (Array.isArray(first.content)) {
      const updated = {
        ...first,
        content: [{ type: 'text' as const, text: formatCacheBustMarker() as TText }, ...first.content],
      };
      return { ...payload, messages: [updated, ...payload.messages.slice(1)] };
    }
  }
  return {
    ...payload,
    messages: [{ role: 'system', content: formatCacheBustMarker() as TText }, ...payload.messages],
  };
};

const hasOpenAIChatAssistantToolCalls = <TText extends TextValue>(
  message: OpenAIChatCompletionsAssistantMessageEx<TText>,
): boolean =>
  (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) || message.function_call != null;

const openAIChatAssistantToUserMessage = <TText extends TextValue>(
  message: OpenAIChatCompletionsAssistantMessageEx<TText>,
): OpenAIChatCompletionsUserMessage<TText> => {
  let content: TText | OpenAIChatCompletionsUserContentPart<TText>[];
  if (Array.isArray(message.content)) {
    content = message.content.map((part): OpenAIChatCompletionsUserContentPart<TText> =>
      part.type === 'refusal' ? { type: 'text', text: part.refusal } : part);
  } else if (isTextValue(message.content)) {
    content = message.content;
  } else if (isTextValue(message.refusal)) {
    content = message.refusal;
  } else {
    content = '' as TText;
  }
  return {
    role: 'user',
    content,
    ...(message.name !== undefined ? { name: message.name } : {}),
  };
};

export const applyOpenAIChatAssistantPrefill = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.assistantPrefill === 'allow' || payload.messages.length === 0) return payload;
  let splitIndex = payload.messages.length;
  while (splitIndex > 0) {
    const candidate = payload.messages[splitIndex - 1]!;
    if (candidate.role !== 'assistant' || hasOpenAIChatAssistantToolCalls(candidate)) break;
    splitIndex -= 1;
  }
  if (splitIndex === payload.messages.length) return payload;
  if (options.assistantPrefill === 'strip') {
    return { ...payload, messages: payload.messages.slice(0, splitIndex) };
  }
  const converted = payload.messages.slice(splitIndex).map(message =>
    openAIChatAssistantToUserMessage(message as OpenAIChatCompletionsAssistantMessageEx<TText>));
  return { ...payload, messages: [...payload.messages.slice(0, splitIndex), ...converted] };
};

const isMergeableOpenAIChatMessage = <TText extends TextValue>(
  message: OpenAIChatCompletionsMessageEx<TText>,
): boolean => {
  if (message.role === 'system' || message.role === 'developer' || message.role === 'user') return true;
  if (message.role === 'assistant') {
    return !hasOpenAIChatAssistantToolCalls(message) && message.audio == null;
  }
  return false;
};

const toOpenAIChatTextParts = <TText extends TextValue>(
  content: TText | readonly unknown[] | null | undefined,
): unknown[] => {
  if (content == null) return [];
  if (Array.isArray(content)) return [...content];
  return isTextValue(content) && isTextValueNonEmpty(content)
    ? [{ type: 'text', text: content }]
    : [];
};

const mergeOpenAIChatMessageContent = <TText extends TextValue>(
  left: TText | readonly unknown[] | null | undefined,
  right: TText | readonly unknown[] | null | undefined,
): TText | readonly unknown[] | null | undefined => {
  if (left == null) return right;
  if (right == null) return left;
  if (isTextValue(left) && isTextValue(right)) return joinTextValues(left, right);
  return [...toOpenAIChatTextParts(left), ...toOpenAIChatTextParts(right)];
};

export const applyOpenAIChatMergeConsecutiveSameRole = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (!options.mergeConsecutiveSameRole || payload.messages.length < 2) return payload;
  let mutated = false;
  const merged: OpenAIChatCompletionsMessageEx<TText>[] = [];
  for (const message of payload.messages) {
    const previous = merged.at(-1);
    if (
      previous !== undefined
      && previous.role === message.role
      && isMergeableOpenAIChatMessage(previous)
      && isMergeableOpenAIChatMessage(message)
      && ('name' in previous ? previous.name : undefined) === ('name' in message ? message.name : undefined)
    ) {
      mutated = true;
      const nextContent = mergeOpenAIChatMessageContent(previous.content, message.content);
      merged[merged.length - 1] = {
        ...previous,
        content: nextContent,
      } as OpenAIChatCompletionsMessageEx<TText>;
    } else {
      merged.push(message);
    }
  }
  return mutated ? { ...payload, messages: merged } : payload;
};

export const applyOpenAIChatMinMaxTokens = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  const clampedCompletion = clampMinMaxTokens(payload.max_completion_tokens, options.minMaxTokens);
  const clampedLegacy = clampMinMaxTokens(payload.max_tokens, options.minMaxTokens);
  if (clampedCompletion === undefined && clampedLegacy === undefined) return payload;
  return {
    ...payload,
    ...(clampedCompletion !== undefined ? { max_completion_tokens: clampedCompletion } : {}),
    ...(clampedLegacy !== undefined ? { max_tokens: clampedLegacy } : {}),
  };
};

// Same-protocol counterpart to translated tool-result media hoisting: when a
// client sends non-text parts (`image_url`, `file`, `input_audio`) inside a
// `tool` message and `openaiChatCompletionsToolResultMedia === 'hoist-to-user'`,
// hoist them into a `user` message placed right after the contiguous `tool` run.
export const applyOpenAIChatToolResultMedia = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsToolResultMedia !== 'hoist-to-user') return payload;
  let hasMedia = false;
  for (const message of payload.messages) {
    if (message.role === 'tool' && Array.isArray(message.content) && message.content.some(part => part.type !== 'text')) {
      hasMedia = true;
      break;
    }
  }
  if (!hasMedia) return payload;

  const out: OpenAIChatCompletionsMessageEx<TText>[] = [];
  let pendingLifted: OpenAIChatCompletionsUserContentPart<TText>[] = [];

  const flushLifted = (): void => {
    if (pendingLifted.length === 0) return;
    out.push({ role: 'user', content: pendingLifted });
    pendingLifted = [];
  };

  for (const message of payload.messages) {
    if (message.role === 'tool' && Array.isArray(message.content)) {
      const textParts: TText[] = [];
      const mediaParts: OpenAIChatCompletionsUserContentPart<TText>[] = [];
      for (const part of message.content) {
        if (part.type === 'text') textParts.push(part.text);
        else mediaParts.push(part);
      }
      if (mediaParts.length > 0) {
        const text = textParts.length === 0 ? '' as TText : concatTextValues(...textParts) as TText;
        const kinds = new Set(mediaParts.map(part => part.type));
        const noun = kinds.size > 1
          ? 'Attachments'
          : kinds.has('image_url')
            ? 'Image output'
            : kinds.has('file')
              ? 'File output'
              : 'Audio output';
        out.push({
          ...message,
          content: isTextValueNonEmpty(text)
            ? text
            : `${noun} is attached in the following user message.` as TText,
        });
        pendingLifted.push(
          { type: 'text', text: `${noun} from tool call ${message.tool_call_id}:` as TText },
          ...mediaParts,
        );
        continue;
      }
    }
    if (message.role !== 'tool' && message.role !== 'function') {
      flushLifted();
    }
    out.push(message);
  }
  flushLifted();
  return { ...payload, messages: out };
};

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
