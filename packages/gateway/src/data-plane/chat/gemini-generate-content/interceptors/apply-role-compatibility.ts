import type { GeminiGenerateContentShapeCleanup } from './types.ts';
import { FIRST_USER_SYSTEM_INSTRUCTION, wrapRoleInstruction, type InstructionRole } from '../../shared/first-user-system-instruction.ts';
import type { GeminiGenerateContentContent } from '@floway-dev/protocols/gemini-generate-content';

const isInstructionRole = (role: GeminiGenerateContentContent['role']): role is InstructionRole =>
  role === 'system' || role === 'developer';

const instructionToUser = (role: InstructionRole, content: GeminiGenerateContentContent): GeminiGenerateContentContent => ({
  ...content,
  role: 'user',
  ...(content.parts === undefined ? {} : { parts: wrapRoleInstruction(role, content.parts, text => ({ text })) }),
});

export const withRoleCompatibilityApplied: GeminiGenerateContentShapeCleanup = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'geminiGenerateContent') return run();
  if (!ctx.candidate.model.enabledFlags.has('rewrite-all-system-to-user')) return run();

  const { systemInstruction, contents } = ctx.payload;
  const systemMessage = systemInstruction?.parts?.length ? instructionToUser('system', systemInstruction) : undefined;
  const first = contents[0];
  const startsWithUser = first && (first.role === undefined || first.role === 'user');
  const rewritten = contents.map(content =>
    isInstructionRole(content.role) ? instructionToUser(content.role, content) : content);
  if (systemMessage) rewritten.unshift(systemMessage);
  ctx.payload = {
    ...ctx.payload,
    contents: rewritten,
    ...(systemMessage || !startsWithUser
      ? { systemInstruction: { parts: [{ text: FIRST_USER_SYSTEM_INSTRUCTION }] } }
      : {}),
  };
  return run();
};
