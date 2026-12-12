import { authFetch } from '../api/auth-fetch';
import { useUserPreferences } from '../stores/use-preferences';
import { azureWebPlugin } from '@floway-dev/upstream-azure-web';
import { chatgptWebPlugin } from '@floway-dev/upstream-chatgpt-web';
import { claudeCodeWebPlugin } from '@floway-dev/upstream-claude-code-web';
import { copilotWebPlugin } from '@floway-dev/upstream-copilot-web';
import { customWebPlugin } from '@floway-dev/upstream-custom-web';
import { kimiCodeWebPlugin } from '@floway-dev/upstream-kimi-code-web';
import { ollamaWebPlugin } from '@floway-dev/upstream-ollama-web';
import { vertexWebPlugin } from '@floway-dev/upstream-vertex-web';
import {
  initUpstreamWebRuntime,
  registerUpstreamWebPlugins,
  upstreamWebRegistry,
} from '@floway-dev/upstream-web';

// Single frontend registration manifest for all built-in upstreams. Order here
// governs the New Upstream picker order across the dashboard.
export const BUILTIN_UPSTREAM_WEB_PLUGINS = [
  customWebPlugin,
  azureWebPlugin,
  vertexWebPlugin,
  copilotWebPlugin,
  chatgptWebPlugin,
  claudeCodeWebPlugin,
  kimiCodeWebPlugin,
  ollamaWebPlugin,
] as const;

initUpstreamWebRuntime({
  fetch: authFetch,
  useQuotaDisplay: () => useUserPreferences().quotaDisplay,
});

registerUpstreamWebPlugins(BUILTIN_UPSTREAM_WEB_PLUGINS);

export { upstreamWebRegistry };
