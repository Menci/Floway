import type { AnthropicMessagesPayloadInterceptor } from './types.ts';
import { FIRST_USER_SYSTEM_INSTRUCTION, wrapRoleInstruction } from '../../shared/first-user-system-instruction.ts';
import type { AnthropicMessagesAssistantMessage, AnthropicMessagesMessage, AnthropicMessagesSystemMessage, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';

const textBlock = (text: string): AnthropicMessagesTextBlockParam => ({ type: 'text', text });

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

export const withRoleCompatibilityApplied: AnthropicMessagesPayloadInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'anthropicMessages') return run();
  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteInlineSystem = rewriteAllSystemToUser || flags.has('rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = flags.has('rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteInlineSystem && !rewriteDisallowedSystem) return run();

  const { system, messages } = ctx.payload;
  const disallowedIndexes = !rewriteInlineSystem && rewriteDisallowedSystem ? disallowedContentSystemMessageIndexes(messages) : undefined;
  const rewritten = messages.map((message, index): AnthropicMessagesMessage =>
    message.role === 'system' && (rewriteInlineSystem || disallowedIndexes?.has(index))
      ? { role: 'user', content: rewriteAllSystemToUser ? wrapRoleInstruction(message.role, message.content, textBlock) : message.content }
      : message);

  const systemMessage: AnthropicMessagesMessage | undefined = rewriteAllSystemToUser && system?.length
    ? { role: 'user', content: wrapRoleInstruction('system', system, textBlock) }
    : undefined;
  const replaceSystem = rewriteAllSystemToUser && (systemMessage !== undefined || messages[0]?.role !== 'user');
  if (systemMessage) rewritten.unshift(systemMessage);
  ctx.payload = {
    ...ctx.payload,
    messages: rewritten,
    ...(replaceSystem ? { system: FIRST_USER_SYSTEM_INSTRUCTION } : {}),
  };

  return run();
};
