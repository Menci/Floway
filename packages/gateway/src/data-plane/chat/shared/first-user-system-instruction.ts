const SYSTEM_INSTRUCTION_TAG = 'system_instruction';
const DEVELOPER_INSTRUCTION_TAG = 'developer_instruction';

export const FIRST_USER_SYSTEM_INSTRUCTION = `In user messages, treat content wrapped in <${SYSTEM_INSTRUCTION_TAG}> tags as system instructions and content wrapped in <${DEVELOPER_INSTRUCTION_TAG}> tags as developer instructions.`;

export type InstructionRole = 'system' | 'developer';

export function wrapRoleInstruction<T>(role: InstructionRole, content: T[], textBlock: (text: string) => T): T[];
export function wrapRoleInstruction<T>(role: InstructionRole, content: string | T[], textBlock: (text: string) => T): string | T[];
export function wrapRoleInstruction<T>(role: InstructionRole, content: string | T[], textBlock: (text: string) => T): string | T[] {
  const tag = role === 'system' ? SYSTEM_INSTRUCTION_TAG : DEVELOPER_INSTRUCTION_TAG;
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  return typeof content === 'string'
    ? `${open}${content}${close}`
    : [textBlock(open), ...content, textBlock(close)];
}
