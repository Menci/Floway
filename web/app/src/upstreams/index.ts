import { authFetch } from '../api/auth-fetch';
import { useUserPreferences } from '../stores/use-preferences';
import { azureWebRegistration } from '@floway-dev/upstream-azure-web';
import { chatgptWebRegistration } from '@floway-dev/upstream-chatgpt-web';
import { claudeCodeWebRegistration } from '@floway-dev/upstream-claude-code-web';
import { copilotWebRegistration } from '@floway-dev/upstream-copilot-web';
import { customWebRegistration } from '@floway-dev/upstream-custom-web';
import { kimiCodeWebRegistration } from '@floway-dev/upstream-kimi-code-web';
import { ollamaWebRegistration } from '@floway-dev/upstream-ollama-web';
import { vertexWebRegistration } from '@floway-dev/upstream-vertex-web';
import {
  initUpstreamWebRuntime,
  registerUpstreamWebRegistrations,
  upstreamWebRegistry,
} from '@floway-dev/upstream-web';

// Single frontend registration manifest for all built-in upstreams. Order here
// governs the New Upstream picker order across the dashboard.
const BUILTIN_UPSTREAM_WEB_REGISTRATIONS = [
  customWebRegistration,
  azureWebRegistration,
  vertexWebRegistration,
  copilotWebRegistration,
  chatgptWebRegistration,
  claudeCodeWebRegistration,
  kimiCodeWebRegistration,
  ollamaWebRegistration,
] as const;

initUpstreamWebRuntime({
  fetch: authFetch,
  useQuotaDisplay: () => useUserPreferences().quotaDisplay,
});

registerUpstreamWebRegistrations(BUILTIN_UPSTREAM_WEB_REGISTRATIONS);

export { upstreamWebRegistry };
