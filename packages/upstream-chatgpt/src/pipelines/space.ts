import type { ChatGPTActiveAccount } from './common/lib/codex-request.ts';
import { defineSpace } from '@floway-dev/pipeline';

export const chatgptAccountSpace = defineSpace<{
  'chatgpt.account': ChatGPTActiveAccount;
}>();
