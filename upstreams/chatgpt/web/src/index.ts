import type { ChatGPTRecord } from './account';
import { ChatGPTConfig } from './config-section';
import { chatgptWebMeta } from './meta';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const chatgptWebRegistration = defineUpstreamWebRegistration<ChatGPTRecord>()({
  ...chatgptWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'ChatGPT',
  ConfigSection: ChatGPTConfig,
});
