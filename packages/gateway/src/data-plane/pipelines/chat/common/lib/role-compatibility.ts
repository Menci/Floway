import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesSystemMessage,
} from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { FlagId } from '@floway-dev/upstream';

const ANTHROPIC_SERVER_TOOL_RESULT_TYPES = new Set([
  'advisor_tool_result',
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
]);

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage | undefined,
): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && ANTHROPIC_SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (messages: readonly AnthropicMessagesMessage[]): ReadonlySet<number> => {
  const invalid = new Set<number>();

  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start++;
      continue;
    }

    let end = start + 1;
    while (messages[end]?.role === 'system') end++;
    const group = messages.slice(start, end) as AnthropicMessagesSystemMessage[];
    const contentIndexes = group.flatMap((message, offset) =>
      isDirectiveOnlySystemMessage(message) ? [] : [start + offset]);
    if (contentIndexes.length > 0) {
      const previous = messages[start - 1];
      const next = messages[end];
      const validPrevious = previous?.role === 'user' || assistantEndsWithServerToolResult(previous);
      const validNext = next === undefined || next.role === 'assistant';
      if (!validPrevious || !validNext) {
        for (const index of contentIndexes) invalid.add(index);
      }
    }
    start = end;
  }

  return invalid;
};

export const applyAnthropicMessagesRoleCompatibility = (
  payload: AnthropicMessagesPayload,
  enabledFlags: readonly FlagId[],
): AnthropicMessagesPayload => {
  const rewriteAllSystemToUser = enabledFlags.includes('rewrite-all-system-to-user');
  const rewriteInlineSystem = rewriteAllSystemToUser || enabledFlags.includes('rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = enabledFlags.includes('rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteInlineSystem && !rewriteDisallowedSystem) return payload;

  const { system, messages } = payload;
  const disallowedIndexes = !rewriteInlineSystem && rewriteDisallowedSystem
    ? disallowedContentSystemMessageIndexes(messages)
    : undefined;
  const rewritten = messages.map((message, index): AnthropicMessagesMessage =>
    message.role === 'system' && (rewriteInlineSystem || disallowedIndexes?.has(index))
      ? { role: 'user', content: message.content }
      : message);

  const systemMessage = rewriteAllSystemToUser && system?.length
    ? { role: 'user' as const, content: system }
    : undefined;
  const needsEmptySystem = rewriteAllSystemToUser && (systemMessage !== undefined || messages[0]?.role !== 'user');
  if (systemMessage) rewritten.unshift(systemMessage);
  return {
    ...payload,
    messages: rewritten,
    ...(needsEmptySystem ? { system: '' } : {}),
  };
};

export const applyGeminiGenerateContentRoleCompatibility = (
  payload: GeminiGenerateContentPayload,
  enabledFlags: readonly FlagId[],
): GeminiGenerateContentPayload => {
  if (!enabledFlags.includes('rewrite-all-system-to-user')) return payload;

  const { systemInstruction, contents } = payload;
  const systemMessage = systemInstruction?.parts?.length ? { ...systemInstruction, role: 'user' } : undefined;
  const first = contents[0];
  const startsWithUser = first && (first.role === undefined || first.role === 'user');
  const rewritten = contents.map(content =>
    content.role === 'system' || content.role === 'developer' ? { ...content, role: 'user' } : content);
  if (systemMessage) rewritten.unshift(systemMessage);
  return {
    ...payload,
    contents: rewritten,
    ...(systemMessage || !startsWithUser
      ? { systemInstruction: { parts: [{ text: '' }] } }
      : {}),
  };
};

export const applyOpenAIChatCompletionsRoleCompatibility = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  const rewriteAllSystemToUser = enabledFlags.includes('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = enabledFlags.includes('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = enabledFlags.includes('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = enabledFlags.includes('rewrite-mid-conv-system-to-user');
  if (!rewriteAllSystemToUser && !rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
    return payload;
  }

  const { messages } = payload;
  const needsEmptySystem = rewriteAllSystemToUser && messages[0]?.role !== 'user';
  let crossedLeadingSystemRun = false;
  const rewritten = messages.map((message): OpenAIChatCompletionsMessage => {
    if (rewriteAllSystemToUser) {
      return message.role === 'system' || message.role === 'developer' ? { ...message, role: 'user' } : message;
    }
    let mapped = message;
    if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    return mapped;
  });

  if (needsEmptySystem) rewritten.unshift({ role: 'system', content: '' });
  return { ...payload, messages: rewritten };
};

export const applyOpenAIResponsesRoleCompatibility = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  const rewriteAllSystemToUser = enabledFlags.includes('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = enabledFlags.includes('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = enabledFlags.includes('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = enabledFlags.includes('rewrite-mid-conv-system-to-user');
  if (!rewriteAllSystemToUser && !rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
    return payload;
  }

  const { instructions, input } = payload;
  const first = input[0];
  const needsEmptyInstructions = rewriteAllSystemToUser
    && (Boolean(instructions) || first?.type !== 'message' || first.role !== 'user');
  let crossedLeadingSystemRun = false;
  const rewritten = input.map((item): CanonicalOpenAIResponsesInputItem => {
    if (item.type !== 'message') {
      crossedLeadingSystemRun = true;
      return item;
    }
    if (rewriteAllSystemToUser) {
      return item.role === 'system' || item.role === 'developer' ? { ...item, role: 'user' } : item;
    }
    let mapped = item;
    if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    return mapped;
  });

  if (rewriteAllSystemToUser && instructions) {
    rewritten.unshift({ type: 'message', role: 'user', content: instructions });
  }
  return {
    ...payload,
    input: rewritten,
    ...(needsEmptyInstructions ? { instructions: '' } : {}),
  };
};
