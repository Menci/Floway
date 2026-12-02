import type { OpenAIResponsesInterceptor } from './types.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesInputContent,
} from '@floway-dev/protocols/openai-responses';

const mergeResponsesContent = (
  prev: string | OpenAIResponsesInputContent[],
  next: string | OpenAIResponsesInputContent[],
): string | OpenAIResponsesInputContent[] => {
  if (typeof prev === 'string' && typeof next === 'string') {
    if (prev.length === 0) return next;
    if (next.length === 0) return prev;
    return `${prev}\n\n${next}`;
  }
  const prevParts = typeof prev === 'string' ? (prev.length > 0 ? [{ type: 'input_text' as const, text: prev }] : []) : prev;
  const nextParts = typeof next === 'string' ? (next.length > 0 ? [{ type: 'input_text' as const, text: next }] : []) : next;
  return [...prevParts, ...nextParts];
};

const mergeConsecutiveInputMessages = (
  items: readonly CanonicalOpenAIResponsesInputItem[],
): CanonicalOpenAIResponsesInputItem[] => {
  const merged: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of items) {
    const prev = merged.at(-1);
    if (
      prev?.type === 'message'
      && item.type === 'message'
      && prev.phase === item.phase
      && prev.role === item.role
      && prev.role !== 'assistant'
      && item.role !== 'assistant'
    ) {
      merged[merged.length - 1] = {
        ...prev,
        content: mergeResponsesContent(prev.content, item.content),
      };
      continue;
    }
    merged.push(item);
  }
  return merged;
};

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
