import type { GeminiGenerateContentShapeCleanup } from './types.ts';
import type { GeminiGenerateContentContent } from '@floway-dev/protocols/gemini-generate-content';

const MERGEABLE_ROLES = new Set(['user', 'developer', 'system']);

const mergeConsecutiveContents = (
  contents: readonly GeminiGenerateContentContent[],
): GeminiGenerateContentContent[] => {
  const merged: GeminiGenerateContentContent[] = [];
  for (const content of contents) {
    const role = content.role ?? 'user';
    const prev = merged.at(-1);
    const prevRole = prev ? (prev.role ?? 'user') : undefined;
    if (prev && prevRole === role && MERGEABLE_ROLES.has(role)) {
      const nextRole = prev.role ?? content.role;
      merged[merged.length - 1] = {
        ...prev,
        ...(nextRole !== undefined ? { role: nextRole } : {}),
        parts: [...(prev.parts ?? []), ...(content.parts ?? [])],
      };
      continue;
    }
    merged.push(content);
  }
  return merged;
};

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
