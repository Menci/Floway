import type { ClaudeCodeAccountCredential } from '../state.ts';
import { defineSpace } from '@floway-dev/pipeline';

export const claudeCodeAccountSpace = defineSpace<{
  'claude-code.account': ClaudeCodeAccountCredential;
}>();
