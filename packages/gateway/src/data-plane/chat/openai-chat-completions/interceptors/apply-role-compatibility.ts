import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import type { OpenAIChatCompletionsMessage } from '@floway-dev/protocols/openai-chat-completions';

export const withRoleCompatibilityApplied: OpenAIChatCompletionsInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'openaiChatCompletions') return run();

  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = flags.has('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = flags.has('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = flags.has('rewrite-mid-conv-system-to-user');
  if (!rewriteAllSystemToUser && !rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) return run();

  const { messages } = ctx.payload;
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
  ctx.payload = { ...ctx.payload, messages: rewritten };
  return run();
};
