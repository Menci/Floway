import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import { mergeConsecutive, mergeStringOrParts } from '../../shared/role-compatibility.ts';
import type {
  OpenAIChatCompletionsDeveloperMessage,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsSystemMessage,
  OpenAIChatCompletionsUserMessage,
} from '@floway-dev/protocols/openai-chat-completions';

type MergeableChatMessage =
  | OpenAIChatCompletionsUserMessage
  | OpenAIChatCompletionsDeveloperMessage
  | OpenAIChatCompletionsSystemMessage;

const isMergeableChatMessage = (message: OpenAIChatCompletionsMessage): message is MergeableChatMessage =>
  message.role === 'user' || message.role === 'developer' || message.role === 'system';

const mergeTextContent = <TMessage extends MergeableChatMessage>(
  prev: TMessage,
  next: TMessage,
): TMessage => ({
  ...prev,
  content: mergeStringOrParts(
    prev.content as string | { type: string }[],
    next.content as string | { type: string }[],
    text => ({ type: 'text' as const, text }),
  ),
});

const mergeConsecutiveMessages = (messages: readonly OpenAIChatCompletionsMessage[]): OpenAIChatCompletionsMessage[] =>
  mergeConsecutive(messages, (prev, next): OpenAIChatCompletionsMessage | undefined => {
    if (!isMergeableChatMessage(prev) || !isMergeableChatMessage(next)) return undefined;
    if (prev.role !== next.role || prev.name !== next.name) return undefined;
    return mergeTextContent(prev, next);
  });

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
