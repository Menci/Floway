import type { CopilotTokenEntry } from '../state.ts';
import { defineSpace } from '@floway-dev/pipeline';

export const copilotAuthSpace = defineSpace<{
  'copilot.auth': CopilotTokenEntry;
}>();
