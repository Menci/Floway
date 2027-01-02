import {
  chatTargetPicker,
  clampMinMaxTokens,
  formatCacheBustMarker,
  joinTextValues,
  prependCacheBustLine,
} from '../../common/index.ts';
import { isJsonObject, isTextValue, isTextValueNonEmpty, concatTextValues, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsUserContentPart,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const openaiChatCompletionsTargetPicker = chatTargetPicker('openaiChatCompletionsTargetProtocol');

// ── Target request shaping (shared by native and translated requests) ─────────

export const shapeOpenAIChatCompletionsRequestPayload = <TText extends TextValue = string>(
  sourcePayload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  // Shape outbound `stream_options` according to `openaiChatCompletionsStreamUsage`:
  // - `include-usage`: force `include_usage: true` so billing and non-streaming
  //   reassembly receive usage frames (`encode-protocol-response` strips the
  //   usage-only chunk if the client did not request it).
  //   https://platform.openai.com/docs/api-reference/chat/create
  // - `continuous`: also attach vLLM/SGLang `continuous_usage_stats: true`.
  //   https://github.com/vllm-project/vllm/blob/d5f0a6e829faa69d1db289bf62b14dae136c02b2/vllm/entrypoints/generate/base/protocol.py#L241-L243
  // - `omit`: strip `stream_options` for upstreams that emit streaming usage
  //   by default or reject `stream_options` (e.g. Mistral, strict proxies).
  let next: OpenAIChatCompletionsPayloadEx<TText>;
  if (options.openaiChatCompletionsStreamUsage === 'omit') {
    if (sourcePayload.stream_options !== undefined) {
      const { stream_options: _omitted, ...rest } = sourcePayload;
      next = rest;
    } else {
      next = sourcePayload;
    }
  } else {
    next = {
      ...sourcePayload,
      stream_options: {
        ...sourcePayload.stream_options,
        include_usage: true,
        ...(options.openaiChatCompletionsStreamUsage === 'continuous' ? { continuous_usage_stats: true } : {}),
      },
    };
  }

  if (options.emptyToolsToolChoiceNone && Array.isArray(next.tools) && next.tools.length === 0) {
    next = { ...next, tool_choice: 'none' };
  }

  if (options.stripPromptCacheKey && next.prompt_cache_key !== undefined) {
    const { prompt_cache_key: _stripped, ...rest } = next;
    next = rest;
  }

  return next;
};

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
        content: prependCacheBustLine(first.content),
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

type MergeableOpenAIChatMessage<TText extends TextValue> = Extract<
  OpenAIChatCompletionsMessageEx<TText>,
  { role: 'system' | 'developer' | 'user' | 'assistant' }
>;

const MERGEABLE_OPENAI_CHAT_KEYS = new Set(['role', 'content', 'name']);

const isMergeableOpenAIChatMessage = <TText extends TextValue>(
  message: OpenAIChatCompletionsMessageEx<TText>,
): message is MergeableOpenAIChatMessage<TText> => {
  if (
    message.role !== 'system'
    && message.role !== 'developer'
    && message.role !== 'user'
    && message.role !== 'assistant'
  ) {
    return false;
  }
  for (const [key, value] of Object.entries(message)) {
    if (MERGEABLE_OPENAI_CHAT_KEYS.has(key) || value == null) continue;
    if ((key === 'tool_calls' || key === 'annotations') && Array.isArray(value) && value.length === 0) continue;
    return false;
  }
  return true;
};

const toOpenAIChatTextParts = <TText extends TextValue>(
  content: TText | readonly unknown[],
): unknown[] => {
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
      && previous.name === message.name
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

const hasHoistableToolMedia = <TText extends TextValue>(
  content: unknown,
): content is readonly OpenAIChatCompletionsUserContentPart<TText>[] => {
  if (!Array.isArray(content)) return false;
  let hasMedia = false;
  for (const part of content) {
    if (!isJsonObject(part)) return false;
    if (part.type === 'text') {
      if (!isTextValue(part.text)) return false;
    } else {
      hasMedia = true;
    }
  }
  return hasMedia;
};

// Native Chat Completions requests bypass translation. Standard Chat
// Completions rejects non-text `tool` parts and requires `tool`/`function`
// responses to stay contiguous after their assistant turn, so lifted
// attachments wait until the run ends.
export const applyOpenAIChatToolResultMedia = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsToolResultMedia !== 'hoist-to-user') return payload;
  if (!payload.messages.some(message => message.role === 'tool' && hasHoistableToolMedia(message.content))) {
    return payload;
  }

  const out: OpenAIChatCompletionsMessageEx<TText>[] = [];
  let pendingLifted: OpenAIChatCompletionsUserContentPart<TText>[] = [];

  const flushLifted = (): void => {
    if (pendingLifted.length === 0) return;
    out.push({ role: 'user', content: pendingLifted });
    pendingLifted = [];
  };

  for (const message of payload.messages) {
    if (message.role === 'tool' && hasHoistableToolMedia<TText>(message.content)) {
      const textParts: TText[] = [];
      const mediaParts: OpenAIChatCompletionsUserContentPart<TText>[] = [];
      for (const part of message.content) {
        if (part.type === 'text') textParts.push(part.text);
        else mediaParts.push(part);
      }
      const text = concatTextValues(...textParts) as TText;
      const kinds = new Set(mediaParts.map(part => part.type));
      const noun = kinds.size > 1
        ? 'Attachments'
        : kinds.has('image_url')
          ? 'Image output'
          : kinds.has('file')
            ? 'File output'
            : kinds.has('input_audio')
              ? 'Audio output'
              : 'Attachments';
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

// `json_object` upstreams such as DeepSeek require the prompt to mention JSON,
// so a system instruction is prepended even when no schema object is present.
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

export const applyOpenAIChatDisableThinkingStyle = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  const style = options.openaiChatCompletionsDisableThinkingStyle;
  if (style === 'effort-none' || payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  switch (style) {
  case 'deepseek-thinking-disabled':
    // https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
    return { ...rest, thinking: { type: 'disabled' } } as OpenAIChatCompletionsPayloadEx<TText>;
  case 'qwen-enable-thinking-false':
    // https://www.alibabacloud.com/help/en/model-studio/deep-thinking
    return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx<TText>;
  }
};

export const applyOpenAIChatMaxTokensParam = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  options: UpstreamOptionValues,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (options.openaiChatCompletionsMaxTokensParam !== 'max_tokens') return payload;
  if (payload.max_completion_tokens === undefined) return payload;
  const { max_completion_tokens, ...rest } = payload;
  return {
    ...rest,
    ...(rest.max_tokens == null ? { max_tokens: max_completion_tokens } : {}),
  };
};

// Mistral strict field allowlist (pydantic `extra=forbid`):
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
// https://github.com/mistralai/client-python/blob/5af31d9b22a108478afafe9c9347c725fb918c07/src/mistralai/client/models/chatcompletionrequest.py
// Two fields are intentionally omitted from the allowlist:
// - `metadata`: clients such as Claude Code put device and session identifiers
//   in `metadata.user_id`, which must not be forwarded upstream.
// - `stream_options`: absent from Mistral's request schema and rejected with
//   `422 extra_forbidden` on strict/hosted Mistral endpoints (e.g. Azure AI
//   Foundry, https://github.com/BerriAI/litellm/issues/11696); Mistral returns
//   streaming `usage` in the final chunk by default without it.
const MISTRAL_REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'watermarking', 'safe_prompt',
]);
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
  return {
    ...narrowed,
    messages,
  };
};
