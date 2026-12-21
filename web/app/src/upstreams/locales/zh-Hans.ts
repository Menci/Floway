import { azureWebZhHans } from '@floway-dev/upstream-azure-web/locales/zh-Hans';
import { chatgptWebZhHans } from '@floway-dev/upstream-chatgpt-web/locales/zh-Hans';
import { claudeCodeWebZhHans } from '@floway-dev/upstream-claude-code-web/locales/zh-Hans';
import { copilotWebZhHans } from '@floway-dev/upstream-copilot-web/locales/zh-Hans';
import { customWebZhHans } from '@floway-dev/upstream-custom-web/locales/zh-Hans';
import { kimiCodeWebZhHans } from '@floway-dev/upstream-kimi-code-web/locales/zh-Hans';
import { ollamaWebZhHans } from '@floway-dev/upstream-ollama-web/locales/zh-Hans';
import { vertexWebZhHans } from '@floway-dev/upstream-vertex-web/locales/zh-Hans';

export const upstreamVendorsZhHans = {
  custom: customWebZhHans,
  azure: azureWebZhHans,
  vertex: vertexWebZhHans,
  copilot: copilotWebZhHans,
  chatgpt: chatgptWebZhHans,
  'claude-code': claudeCodeWebZhHans,
  'kimi-code': kimiCodeWebZhHans,
  ollama: ollamaWebZhHans,
} as const;
