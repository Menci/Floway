import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import type {
  OpenAIChatCompletionsDeveloperMessage,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsSystemMessage,
  OpenAIChatCompletionsUserMessage,
} from '@floway-dev/protocols/openai-chat-completions';

const joinText = (prev: string, next: string): string => {
  if (prev.length === 0) return next;
  if (next.length === 0) return prev;
  return `${prev}\n\n${next}`;
};

const mergeContent = <TPart>(
  prev: string | TPart[],
  next: string | TPart[],
  toTextPart: (text: string) => TPart,
): string | TPart[] => {
  if (typeof prev === 'string' && typeof next === 'string') return joinText(prev, next);
  const prevParts = typeof prev === 'string' ? (prev.length > 0 ? [toTextPart(prev)] : []) : prev;
  const nextParts = typeof next === 'string' ? (next.length > 0 ? [toTextPart(next)] : []) : next;
  return [...prevParts, ...nextParts];
};

const mergeConsecutiveMessages = (messages: readonly OpenAIChatCompletionsMessage[]): OpenAIChatCompletionsMessage[] => {
  const merged: OpenAIChatCompletionsMessage[] = [];
  for (const message of messages) {
    const prev = merged.at(-1);
    if (prev?.role === 'user' && message.role === 'user' && prev.name === message.name) {
      const combined: OpenAIChatCompletionsUserMessage = {
        ...prev,
        content: mergeContent(prev.content, message.content, text => ({ type: 'text', text })),
      };
      merged[merged.length - 1] = combined;
      continue;
    }
    if (prev?.role === 'developer' && message.role === 'developer' && prev.name === message.name) {
      const combined: OpenAIChatCompletionsDeveloperMessage = {
        ...prev,
        content: mergeContent(prev.content, message.content, text => ({ type: 'text', text })),
      };
      merged[merged.length - 1] = combined;
      continue;
    }
    if (prev?.role === 'system' && message.role === 'system' && prev.name === message.name) {
      const combined: OpenAIChatCompletionsSystemMessage = {
        ...prev,
        content: mergeContent(prev.content, message.content, text => ({ type: 'text', text })),
      };
      merged[merged.length - 1] = combined;
      continue;
    }
    merged.push(message);
  }
  return merged;
};

export const withRoleCompatibilityApplied: OpenAIChatCompletionsInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'openaiChatCompletions') return run();

  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = flags.has('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = flags.has('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = flags.has('rewrite-mid-conv-system-to-user');
  const mergeConsecutiveSameRole = flags.has('merge-consecutive-same-role-messages');
  const hasRoleRewrite = rewriteAllSystemToUser || rewriteSystemToDeveloper || rewriteDeveloperToSystem || rewriteMidConvSystemToUser;
  if (!hasRoleRewrite && !mergeConsecutiveSameRole) return run();

  const { messages } = ctx.payload;
  const needsEmptySystem = rewriteAllSystemToUser && messages[0]?.role !== 'user';
  let crossedLeadingSystemRun = false;
  const rewritten = hasRoleRewrite
    ? messages.map((message): OpenAIChatCompletionsMessage => {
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
      })
    : [...messages];

  if (needsEmptySystem) rewritten.unshift({ role: 'system', content: '' });
  const finalMessages = mergeConsecutiveSameRole ? mergeConsecutiveMessages(rewritten) : rewritten;
  ctx.payload = { ...ctx.payload, messages: finalMessages };
  return run();
};
