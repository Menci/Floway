import type { OpenAIResponsesInterceptor } from './types.ts';
import { mergeConsecutive, mergeStringOrParts } from '../../shared/role-compatibility.ts';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

const mergeConsecutiveInputMessages = (
  items: readonly CanonicalOpenAIResponsesInputItem[],
): CanonicalOpenAIResponsesInputItem[] =>
  mergeConsecutive(items, (prev, next): CanonicalOpenAIResponsesInputItem | undefined => {
    if (
      prev.type !== 'message'
      || next.type !== 'message'
      || prev.role === 'assistant'
      || next.role === 'assistant'
      || prev.role !== next.role
      || prev.phase !== next.phase
      || prev.status !== next.status
    ) {
      return undefined;
    }
    const { id: _droppedId, ...rest } = prev;
    return {
      ...rest,
      content: mergeStringOrParts(prev.content, next.content, text => ({ type: 'input_text' as const, text })),
    };
  });

export const withRoleCompatibilityApplied: OpenAIResponsesInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'openaiResponses') return run();

  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = flags.has('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = flags.has('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = flags.has('rewrite-mid-conv-system-to-user');
  const mergeConsecutiveSameRole = flags.has('merge-consecutive-same-role-messages');
  const hasRoleRewrite = rewriteAllSystemToUser || rewriteSystemToDeveloper || rewriteDeveloperToSystem || rewriteMidConvSystemToUser;
  if (!hasRoleRewrite && !mergeConsecutiveSameRole) return run();

  const { instructions, input } = ctx.payload;
  const first = input[0];
  const needsEmptyInstructions = rewriteAllSystemToUser && (Boolean(instructions) || first?.type !== 'message' || first.role !== 'user');
  let crossedLeadingSystemRun = false;
  const rewritten = hasRoleRewrite
    ? input.map((item): CanonicalOpenAIResponsesInputItem => {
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
      })
    : [...input];

  if (rewriteAllSystemToUser && instructions) rewritten.unshift({ type: 'message', role: 'user', content: instructions });
  const finalInput = mergeConsecutiveSameRole ? mergeConsecutiveInputMessages(rewritten) : rewritten;
  ctx.payload = {
    ...ctx.payload,
    input: finalInput,
    ...(needsEmptyInstructions ? { instructions: '' } : {}),
  };

  return run();
};
