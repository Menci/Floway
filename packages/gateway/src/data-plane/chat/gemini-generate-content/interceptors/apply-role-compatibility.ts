import type { GeminiGenerateContentShapeCleanup } from './types.ts';
import { mergeConsecutive } from '../../shared/role-compatibility.ts';
import type { GeminiGenerateContentContent } from '@floway-dev/protocols/gemini-generate-content';

const MERGEABLE_ROLES = new Set(['user', 'developer', 'system']);

const mergeConsecutiveContents = (
  contents: readonly GeminiGenerateContentContent[],
): GeminiGenerateContentContent[] =>
  mergeConsecutive(contents, (prev, next) => {
    const role = next.role ?? 'user';
    if ((prev.role ?? 'user') !== role || !MERGEABLE_ROLES.has(role)) return undefined;
    const nextRole = prev.role ?? next.role;
    return {
      ...prev,
      ...(nextRole !== undefined ? { role: nextRole } : {}),
      parts: [...(prev.parts ?? []), ...(next.parts ?? [])],
    };
  });

export const withRoleCompatibilityApplied: GeminiGenerateContentShapeCleanup = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'geminiGenerateContent') return run();
  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const mergeConsecutiveSameRole = flags.has('merge-consecutive-same-role-messages');
  if (!rewriteAllSystemToUser && !mergeConsecutiveSameRole) return run();

  const { systemInstruction, contents } = ctx.payload;
  const systemMessage = rewriteAllSystemToUser && systemInstruction?.parts?.length ? { ...systemInstruction, role: 'user' } : undefined;
  const first = contents[0];
  const startsWithUser = first && (first.role === undefined || first.role === 'user');
  const rewritten = rewriteAllSystemToUser
    ? contents.map(content =>
        content.role === 'system' || content.role === 'developer' ? { ...content, role: 'user' } : content)
    : [...contents];
  if (systemMessage) rewritten.unshift(systemMessage);
  const finalContents = mergeConsecutiveSameRole ? mergeConsecutiveContents(rewritten) : rewritten;
  ctx.payload = {
    ...ctx.payload,
    contents: finalContents,
    ...(rewriteAllSystemToUser && (systemMessage || !startsWithUser)
      ? { systemInstruction: { parts: [{ text: '' }] } }
      : {}),
  };
  return run();
};
