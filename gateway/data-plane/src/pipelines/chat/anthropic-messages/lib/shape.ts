import {
  chatTargetPicker,
  clampMinMaxTokens,
  formatCacheBustMarker,
  joinTextValues,
  prependCacheBustLine,
} from '../../common/index.ts';
import { isTextValue, isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesSystemMessage,
  AnthropicMessagesUserMessage,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const anthropicMessagesGenerateTargetPicker = chatTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
], 'anthropicMessagesTargetProtocol');

const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripBillingAttributionFromPayload = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  anthropicBeta: readonly string[],
  options: UpstreamOptionValues,
) => {
  if (!options.anthropicMessagesStripBillingAttribution) return { payload, anthropicBeta };
  const nextBeta = anthropicBeta.filter(beta => beta !== CLAUDE_CODE_BETA);

  let nextPayload = payload;
  if (typeof payload.system === 'string') {
    const system = stripBillingText(payload.system) as TText;
    const { system: _system, ...rest } = payload;
    nextPayload = isTextValueNonEmpty(system) ? { ...rest, system } : rest;
  } else if (Array.isArray(payload.system)) {
    const system = payload.system
      .map(block => (typeof block.text === 'string'
        ? { ...block, text: stripBillingText(block.text) as TText }
        : block))
      .filter(block => isTextValueNonEmpty(block.text));
    const { system: _system, ...rest } = payload;
    nextPayload = system.length > 0 ? { ...rest, system } : rest;
  }

  return { payload: nextPayload, anthropicBeta: nextBeta };
};

export const normalizeEmptyToolsToolChoice = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  if (!options.emptyToolsToolChoiceNone) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return { ...payload, tool_choice: { type: 'none' } };
};

const SERVER_TOOL_RESULT_TYPES = new Set([
  'advisor_tool_result',
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
]);

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage<TextValue>): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage<TextValue> | undefined,
): message is AnthropicMessagesAssistantMessage<TextValue> => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
): ReadonlySet<number> => {
  const invalid = new Set<number>();

  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start += 1;
      continue;
    }

    let end = start + 1;
    while (messages[end]?.role === 'system') end += 1;
    const group = messages.slice(start, end) as AnthropicMessagesSystemMessage<TextValue>[];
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

const hasNonEmptyAnthropicSystem = <TText extends TextValue>(
  system: AnthropicMessagesPayload<TText>['system'],
): system is NonNullable<AnthropicMessagesPayload<TText>['system']> => {
  if (system === undefined) return false;
  if (Array.isArray(system)) return system.length > 0;
  return isTextValueNonEmpty(system);
};

export const applyAnthropicForceBreakPrefixCache = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  if (!options.forceBreakPrefixCache) return payload;
  if (payload.system === undefined) {
    return { ...payload, system: formatCacheBustMarker() as TText };
  }
  if (Array.isArray(payload.system)) {
    return {
      ...payload,
      system: [{ type: 'text', text: formatCacheBustMarker() as TText }, ...payload.system],
    };
  }
  return {
    ...payload,
    system: isTextValueNonEmpty(payload.system)
      ? prependCacheBustLine(payload.system)
      : formatCacheBustMarker() as TText,
  };
};

const hasAnthropicToolUse = <TText extends TextValue>(
  message: AnthropicMessagesAssistantMessage<TText>,
): boolean =>
  Array.isArray(message.content)
  && message.content.some(block =>
    block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use');

const anthropicAssistantToUserMessage = <TText extends TextValue>(
  message: AnthropicMessagesAssistantMessage<TText>,
): AnthropicMessagesUserMessage<TText> | null => {
  if (!Array.isArray(message.content)) {
    return { role: 'user', content: message.content };
  }
  const kept = message.content.filter(block =>
    block.type !== 'thinking' && block.type !== 'redacted_thinking');
  return kept.length === 0 ? null : { role: 'user', content: kept };
};

export const applyAnthropicAssistantPrefill = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  if (options.assistantPrefill === 'allow' || payload.messages.length === 0) return payload;
  let splitIndex = payload.messages.length;
  while (splitIndex > 0) {
    const candidate = payload.messages[splitIndex - 1]!;
    if (candidate.role !== 'assistant' || hasAnthropicToolUse(candidate)) break;
    splitIndex -= 1;
  }
  if (splitIndex === payload.messages.length) return payload;
  if (options.assistantPrefill === 'strip') {
    return { ...payload, messages: payload.messages.slice(0, splitIndex) };
  }
  const converted: AnthropicMessagesMessage<TText>[] = [];
  for (const message of payload.messages.slice(splitIndex)) {
    const userMessage = anthropicAssistantToUserMessage(message as AnthropicMessagesAssistantMessage<TText>);
    if (userMessage !== null) converted.push(userMessage);
  }
  return { ...payload, messages: [...payload.messages.slice(0, splitIndex), ...converted] };
};

const toAnthropicBlocks = <TText extends TextValue>(
  content: TText | readonly unknown[],
): unknown[] => {
  if (Array.isArray(content)) return [...content];
  return isTextValue(content) && isTextValueNonEmpty(content)
    ? [{ type: 'text', text: content }]
    : [];
};

export const applyAnthropicMergeConsecutiveSameRole = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  if (!options.mergeConsecutiveSameRole || payload.messages.length < 2) return payload;
  let mutated = false;
  const merged: AnthropicMessagesMessage<TText>[] = [];
  for (const message of payload.messages) {
    const previous = merged.at(-1);
    const canMerge = previous !== undefined
      && previous.role === message.role
      && !(previous.role === 'system' && isDirectiveOnlySystemMessage(previous))
      && !(message.role === 'system' && isDirectiveOnlySystemMessage(message));
    if (canMerge) {
      mutated = true;
      const nextContent = isTextValue(previous.content) && isTextValue(message.content)
        ? joinTextValues(previous.content, message.content)
        : [...toAnthropicBlocks(previous.content), ...toAnthropicBlocks(message.content)];
      merged[merged.length - 1] = {
        ...previous,
        content: nextContent,
      } as AnthropicMessagesMessage<TText>;
    } else {
      merged.push(message);
    }
  }
  return mutated ? { ...payload, messages: merged } : payload;
};

export const applyAnthropicMinMaxTokens = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  const clamped = clampMinMaxTokens(payload.max_tokens, options.minMaxTokens);
  return clamped === undefined ? payload : { ...payload, max_tokens: clamped };
};

export const applyAnthropicRoleCompatibility = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  options: UpstreamOptionValues,
): AnthropicMessagesPayload<TText> => {
  const rewriteAllSystemToUser = options.instructionRole === 'user';
  const inlineSystem = options.inlineSystem;
  if (!rewriteAllSystemToUser && inlineSystem === 'keep') return payload;

  const rewriteInlineSystem = rewriteAllSystemToUser || inlineSystem === 'rewrite-all';
  const disallowedIndexes = !rewriteInlineSystem && inlineSystem === 'rewrite-disallowed'
    ? disallowedContentSystemMessageIndexes(payload.messages)
    : undefined;

  let mutatedMessages = false;
  const messages = payload.messages.map((message, index): AnthropicMessagesMessage<TText> => {
    if (message.role === 'system' && (rewriteInlineSystem || disallowedIndexes?.has(index))) {
      mutatedMessages = true;
      return { role: 'user', content: message.content };
    }
    return message;
  });

  if (!rewriteAllSystemToUser) {
    return mutatedMessages ? { ...payload, messages } : payload;
  }

  const systemMessage = hasNonEmptyAnthropicSystem(payload.system)
    ? { role: 'user' as const, content: payload.system }
    : undefined;
  const needsEmptySystem = systemMessage !== undefined || payload.messages[0]?.role !== 'user';
  if (systemMessage !== undefined) messages.unshift(systemMessage);
  if (!mutatedMessages && systemMessage === undefined && (!needsEmptySystem || payload.system === '')) {
    return payload;
  }

  return {
    ...payload,
    messages,
    ...(needsEmptySystem ? { system: '' as TText } : {}),
  };
};
