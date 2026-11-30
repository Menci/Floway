import type { OpenAIResponsesInterceptor } from './types.ts';
import { FIRST_USER_SYSTEM_INSTRUCTION, wrapRoleInstruction } from '../../shared/first-user-system-instruction.ts';
import type { CanonicalOpenAIResponsesInputItem, OpenAIResponsesInputContent } from '@floway-dev/protocols/openai-responses';

const inputText = (text: string): OpenAIResponsesInputContent => ({ type: 'input_text', text });

export const withRoleCompatibilityApplied: OpenAIResponsesInterceptor = (ctx, _gatewayCtx, run) => {
  if (ctx.targetApi !== 'openaiResponses') return run();

  const flags = ctx.candidate.model.enabledFlags;
  const rewriteAllSystemToUser = flags.has('rewrite-all-system-to-user');
  const rewriteSystemToDeveloper = flags.has('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = flags.has('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = flags.has('rewrite-mid-conv-system-to-user');
  if (!rewriteAllSystemToUser && !rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) return run();

  const { instructions, input } = ctx.payload;
  const first = input[0];
  const replaceInstructions = rewriteAllSystemToUser && (Boolean(instructions) || first?.type !== 'message' || first.role !== 'user');
  let crossedLeadingSystemRun = false;
  const rewritten = input.map((item): CanonicalOpenAIResponsesInputItem => {
    if (item.type !== 'message') {
      crossedLeadingSystemRun = true;
      return item;
    }
    if (rewriteAllSystemToUser) {
      return item.role === 'system' || item.role === 'developer'
        ? { ...item, role: 'user', content: wrapRoleInstruction(item.role, item.content, inputText) }
        : item;
    }
    let mapped = item;
    if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    return mapped;
  });

  if (rewriteAllSystemToUser && instructions) {
    rewritten.unshift({ type: 'message', role: 'user', content: wrapRoleInstruction('system', instructions, inputText) });
  }
  ctx.payload = {
    ...ctx.payload,
    input: rewritten,
    ...(replaceInstructions ? { instructions: FIRST_USER_SYSTEM_INSTRUCTION } : {}),
  };

  return run();
};
