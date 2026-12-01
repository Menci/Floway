import type { UpstreamPlugin } from '@floway-dev/upstream';
import { azurePlugin } from '@floway-dev/upstream-azure';
import { createChatGPTPlugin } from '@floway-dev/upstream-chatgpt';
import { createClaudeCodePlugin } from '@floway-dev/upstream-claude-code';
import { createCopilotPlugin } from '@floway-dev/upstream-copilot';
import { customPlugin } from '@floway-dev/upstream-custom';
import { createKimiCodePlugin } from '@floway-dev/upstream-kimi-code';
import { createOllamaPlugin } from '@floway-dev/upstream-ollama';

export const createAllUpstreamPlugins = (): UpstreamPlugin[] => [
  customPlugin,
  azurePlugin,
  createOllamaPlugin(),
  createKimiCodePlugin(),
  createClaudeCodePlugin(),
  createChatGPTPlugin(),
  createCopilotPlugin(),
];
