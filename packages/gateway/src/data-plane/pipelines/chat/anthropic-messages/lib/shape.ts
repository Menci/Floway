import { chatTargetPicker } from '../../common/index.ts';
import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayloadEx,
  AnthropicMessagesSystemMessage,
} from '@floway-dev/protocols/anthropic-messages';
import {
  isJsonObject,
  type AnthropicMessagesCacheTtl,
} from '@floway-dev/protocols/common';
import {
  hasFlag,
  type FlagId,
} from '@floway-dev/upstream';

export const anthropicMessagesGenerateTargetPicker = chatTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching#1-hour-cache-duration
const EXTENDED_CACHE_TTL_BETA = 'extended-cache-ttl-2025-04-11';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripBillingAttributionFromPayload = (
  payload: AnthropicMessagesPayloadEx,
  anthropicBeta: readonly string[],
  flags: readonly FlagId[],
) => {
  if (!hasFlag(flags, 'strip-billing-attribution')) return { payload, anthropicBeta };
  const nextBeta = anthropicBeta.filter(beta => beta !== CLAUDE_CODE_BETA);

  let nextPayload = payload;
  if (typeof payload.system === 'string') {
    const system = stripBillingText(payload.system);
    const { system: _system, ...rest } = payload;
    nextPayload = system.length > 0 ? { ...rest, system } : rest;
  } else if (Array.isArray(payload.system)) {
    const system = payload.system
      .map(block => ({ ...block, text: stripBillingText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = payload;
    nextPayload = system.length > 0 ? { ...rest, system } : rest;
  }

  return { payload: nextPayload, anthropicBeta: nextBeta };
};

export const disableReasoningOnForcedToolChoice = (
  payload: AnthropicMessagesPayloadEx,
  flags: readonly FlagId[],
): AnthropicMessagesPayloadEx => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  const type = payload.tool_choice?.type;
  if (type !== 'tool' && type !== 'any') return payload;

  const { output_config, ...rest } = payload;
  const next: AnthropicMessagesPayloadEx = { ...rest, thinking: { type: 'disabled' as const } };
  if (output_config !== undefined) {
    const { effort: _effort, ...remaining } = output_config;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const normalizeEmptyToolsToolChoice = (
  payload: AnthropicMessagesPayloadEx,
  flags: readonly FlagId[],
): AnthropicMessagesPayloadEx => {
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
  payload: AnthropicMessagesPayloadEx,
  flags: readonly FlagId[],
): AnthropicMessagesPayloadEx => {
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

const mapIfChanged = <T>(items: readonly T[], transform: (item: T) => T): T[] => {
  let changed = false;
  const next = items.map(item => {
    const updated = transform(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : (items as T[]);
};

const rewriteEphemeralCacheControl = (
  value: unknown,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): unknown => {
  if (!isJsonObject(value) || value.type !== 'ephemeral') return value;
  state.sawBreakpoint = true;
  if (targetTtl === '1h') {
    return value.ttl === '1h' ? value : { ...value, ttl: '1h' };
  }
  // Anthropic defaults omitted `ttl` to 5 minutes; stripping the property keeps
  // forced 5m breakpoints compatible with upstreams that reject explicit `ttl`.
  // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
  if (!Object.hasOwn(value, 'ttl')) return value;
  const { ttl: _ttl, ...rest } = value;
  return rest;
};

const rewriteBlockCacheControl = <T>(
  block: T,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): T => {
  if (!isJsonObject(block) || !Object.hasOwn(block, 'cache_control')) return block;
  const nextCacheControl = rewriteEphemeralCacheControl(block.cache_control, targetTtl, state);
  return nextCacheControl === block.cache_control
    ? block
    : ({ ...block, cache_control: nextCacheControl } as T);
};

const rewriteMessageBlockCacheControl = <T>(
  block: T,
  targetTtl: '5m' | '1h',
  state: { sawBreakpoint: boolean },
): T => {
  const updated = rewriteBlockCacheControl(block, targetTtl, state);
  if (!isJsonObject(updated) || updated.type !== 'tool_result' || !Array.isArray(updated.content)) {
    return updated;
  }
  const inner = mapIfChanged(
    updated.content,
    item => rewriteBlockCacheControl(item, targetTtl, state),
  );
  return inner === updated.content ? updated : ({ ...updated, content: inner } as T);
};

export const overrideAnthropicMessagesCacheTtl = (
  payload: AnthropicMessagesPayloadEx,
  anthropicBeta: readonly string[],
  ttl: AnthropicMessagesCacheTtl,
): {
  readonly payload: AnthropicMessagesPayloadEx;
  readonly anthropicBeta: readonly string[];
} => {
  if (ttl === 'off') return { payload, anthropicBeta };

  const state = { sawBreakpoint: false };
  const payloadWithTopLevel = payload as AnthropicMessagesPayloadEx & { cache_control?: unknown };
  const hasTopLevel = Object.hasOwn(payloadWithTopLevel, 'cache_control');
  const nextTopLevel = hasTopLevel
    ? rewriteEphemeralCacheControl(payloadWithTopLevel.cache_control, ttl, state)
    : undefined;

  const nextTools = payload.tools !== undefined
    ? mapIfChanged(payload.tools, tool => rewriteBlockCacheControl(tool, ttl, state))
    : payload.tools;

  const nextSystem = Array.isArray(payload.system)
    ? mapIfChanged(payload.system, block => rewriteBlockCacheControl(block, ttl, state))
    : payload.system;

  const nextMessages = mapIfChanged(payload.messages, message => {
    if (!Array.isArray(message.content)) return message;
    const content = mapIfChanged(
      message.content as readonly unknown[],
      block => rewriteMessageBlockCacheControl(block, ttl, state),
    );
    return content === (message.content as readonly unknown[])
      ? message
      : ({ ...message, content } as typeof message);
  });

  const topLevelChanged = hasTopLevel && nextTopLevel !== payloadWithTopLevel.cache_control;
  const nextPayload = !topLevelChanged
    && nextTools === payload.tools
    && nextSystem === payload.system
    && nextMessages === payload.messages
    ? payload
    : ({
        ...payload,
        ...(topLevelChanged ? { cache_control: nextTopLevel } : {}),
        ...(nextTools !== payload.tools ? { tools: nextTools } : {}),
        ...(nextSystem !== payload.system ? { system: nextSystem } : {}),
        ...(nextMessages !== payload.messages ? { messages: nextMessages } : {}),
      } as AnthropicMessagesPayloadEx);

  const nextBeta = ttl === '1h'
    && state.sawBreakpoint
    && !anthropicBeta.includes(EXTENDED_CACHE_TTL_BETA)
    ? [...anthropicBeta, EXTENDED_CACHE_TTL_BETA]
    : anthropicBeta;

  return { payload: nextPayload, anthropicBeta: nextBeta };
};
