import type { GeminiGenerateContentShapeCleanup } from './types.ts';

export const withRoleCompatibilityApplied: GeminiGenerateContentShapeCleanup = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'geminiGenerateContent') return run();
  if (!ctx.candidate.model.enabledFlags.has('rewrite-all-system-to-user')) return run();

  const { systemInstruction, contents } = ctx.payload;
  const systemMessage = systemInstruction?.parts?.length ? { ...systemInstruction, role: 'user' } : undefined;
  const first = contents[0];
  const startsWithUser = first && (first.role === undefined || first.role === 'user');
  const rewritten = contents.map(content =>
    content.role === 'system' || content.role === 'developer' ? { ...content, role: 'user' } : content);
  if (systemMessage) rewritten.unshift(systemMessage);
  ctx.payload = {
    ...ctx.payload,
    contents: rewritten,
    ...(systemMessage || !startsWithUser
      ? { systemInstruction: { parts: [{ text: '' }] } }
      : {}),
  };
  return run();
};
