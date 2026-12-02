import type { AnthropicMessagesPayloadInterceptor } from './types.ts';
import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesInputContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesSystemMessage,
  AnthropicMessagesUserContentBlock,
  AnthropicMessagesUserMessage,
} from '@floway-dev/protocols/anthropic-messages';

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

const assistantEndsWithServerToolResult = (message: AnthropicMessagesMessage | undefined): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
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
    const contentIndexes = group.flatMap((message, offset) => isDirectiveOnlySystemMessage(message) ? [] : [start + offset]);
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

const mergeStringOrBlocks = <TBlock>(
  prev: string | TBlock[],
  next: string | TBlock[],
  toTextBlock: (text: string) => TBlock,
): string | TBlock[] => {
  if (typeof prev === 'string' && typeof next === 'string') {
    if (prev.length === 0) return next;
    if (next.length === 0) return prev;
    return `${prev}\n\n${next}`;
  }
  const prevBlocks = typeof prev === 'string' ? (prev.length > 0 ? [toTextBlock(prev)] : []) : prev;
  const nextBlocks = typeof next === 'string' ? (next.length > 0 ? [toTextBlock(next)] : []) : next;
  return [...prevBlocks, ...nextBlocks];
};

const mergeConsecutiveMessages = (messages: readonly AnthropicMessagesMessage[]): AnthropicMessagesMessage[] => {
  const merged: AnthropicMessagesMessage[] = [];
  for (const message of messages) {
    const prev = merged.at(-1);
    if (prev?.role === 'user' && message.role === 'user') {
      const combined: AnthropicMessagesUserMessage = {
        ...prev,
        content: mergeStringOrBlocks<AnthropicMessagesUserContentBlock>(
          prev.content,
          message.content,
          text => ({ type: 'text', text }),
        ),
      };
      merged[merged.length - 1] = combined;
      continue;
    }
    if (
      prev?.role === 'system'
      && message.role === 'system'
      && prev.output_config == null
      && message.output_config == null
    ) {
      const combined: AnthropicMessagesSystemMessage = {
        ...prev,
        content: mergeStringOrBlocks<AnthropicMessagesInputContentBlock>(
          prev.content,
          message.content,
          text => ({ type: 'text', text }),
        ),
      };
      merged[merged.length - 1] = combined;
      continue;
    }
    merged.push(message);
  }
  return merged;
};

export const withRoleCompatibilityApplied: AnthropicMessagesPayloadInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'anthropicMessages') return run();
  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteInlineSystem = rewriteAllSystemToUser || flags.has('rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = flags.has('rewrite-disallowed-mid-conv-system-to-user');
  const mergeConsecutiveSameRole = flags.has('merge-consecutive-same-role-messages');
  if (!rewriteInlineSystem && !rewriteDisallowedSystem && !mergeConsecutiveSameRole) return run();

  const { system, messages } = ctx.payload;
  const disallowedIndexes = !rewriteInlineSystem && rewriteDisallowedSystem ? disallowedContentSystemMessageIndexes(messages) : undefined;
  const rewritten = (rewriteInlineSystem || rewriteDisallowedSystem)
    ? messages.map((message, index): AnthropicMessagesMessage =>
        message.role === 'system' && (rewriteInlineSystem || disallowedIndexes?.has(index))
          ? { role: 'user', content: message.content }
          : message)
    : [...messages];

  const systemMessage = rewriteAllSystemToUser && system?.length ? { role: 'user' as const, content: system } : undefined;
  const needsEmptySystem = rewriteAllSystemToUser && (systemMessage !== undefined || messages[0]?.role !== 'user');
  if (systemMessage) rewritten.unshift(systemMessage);
  const finalMessages = mergeConsecutiveSameRole ? mergeConsecutiveMessages(rewritten) : rewritten;
  ctx.payload = {
    ...ctx.payload,
    messages: finalMessages,
    ...(needsEmptySystem ? { system: '' } : {}),
  };

  return run();
};
