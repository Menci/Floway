import { chatTargetPicker } from '../../common/index.ts';
import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesSystemMessage,
} from '@floway-dev/protocols/anthropic-messages';
import {
  hasFlag,
  type AnthropicMessagesUpstreamPayload,
  type FlagId,
} from '@floway-dev/upstream';

export const anthropicMessagesGenerateTarget = chatTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripBillingAttributionFromPayload = (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  flags: readonly FlagId[],
): AnthropicMessagesUpstreamPayload => {
  if (!hasFlag(flags, 'strip-billing-attribution')) return upstreamPayload;
  const anthropicBeta = upstreamPayload.anthropicBeta.filter(beta => beta !== CLAUDE_CODE_BETA);
  const { body } = upstreamPayload;

  let nextBody = body;
  if (typeof body.system === 'string') {
    const system = stripBillingText(body.system);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  } else if (Array.isArray(body.system)) {
    const system = body.system
      .map(block => ({ ...block, text: stripBillingText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  }

  return { body: nextBody, anthropicBeta };
};

export const disableReasoningOnForcedToolChoice = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  const type = payload.tool_choice?.type;
  if (type !== 'tool' && type !== 'any') return payload;

  const { output_config, ...rest } = payload;
  const next: AnthropicMessagesPayload = { ...rest, thinking: { type: 'disabled' as const } };
  if (output_config !== undefined) {
    const { effort: _effort, ...remaining } = output_config;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const normalizeEmptyToolsToolChoice = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!hasFlag(flags, 'empty-tools-tool-choice-none')) return payload;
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

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage | undefined,
): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (
  messages: readonly AnthropicMessagesMessage[],
): ReadonlySet<number> => {
  const invalid = new Set<number>();

  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start += 1;
      continue;
    }

    let end = start + 1;
    while (messages[end]?.role === 'system') end += 1;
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

export const applyAnthropicRoleCompatibility = (
  payload: AnthropicMessagesPayload,
  flags: readonly FlagId[],
): AnthropicMessagesPayload => {
  const rewriteAllSystem = hasFlag(flags, 'rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = hasFlag(flags, 'rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteAllSystem && !rewriteDisallowedSystem) return payload;

  const disallowedIndexes = rewriteDisallowedSystem
    ? disallowedContentSystemMessageIndexes(payload.messages)
    : new Set<number>();

  return {
    ...payload,
    messages: payload.messages.map((message, index) =>
      message.role === 'system' && (rewriteAllSystem || disallowedIndexes.has(index))
        ? { role: 'user' as const, content: message.content }
        : message),
  };
};

export const shapeAnthropicMessagesSharedPayload = (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  modelId: string,
  flags: readonly FlagId[],
): AnthropicMessagesUpstreamPayload => {
  const withModel: AnthropicMessagesUpstreamPayload = upstreamPayload.body.model === modelId
    ? upstreamPayload
    : { ...upstreamPayload, body: { ...upstreamPayload.body, model: modelId } };
  const stripped = stripBillingAttributionFromPayload(withModel, flags);
  const withoutReasoning = disableReasoningOnForcedToolChoice(stripped.body, flags);
  const normalizedTools = normalizeEmptyToolsToolChoice(withoutReasoning, flags);
  return normalizedTools === stripped.body
    ? stripped
    : { ...stripped, body: normalizedTools };
};
