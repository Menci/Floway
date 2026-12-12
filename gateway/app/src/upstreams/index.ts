import { upstreamRegistry } from '@floway-dev/upstream';
import { azureControlPlanePlugin } from '@floway-dev/upstream-azure-control-plane';
import { chatgptControlPlanePlugin } from '@floway-dev/upstream-chatgpt-control-plane';
import { claudeCodeControlPlanePlugin } from '@floway-dev/upstream-claude-code-control-plane';
import { copilotControlPlanePlugin } from '@floway-dev/upstream-copilot-control-plane';
import { customControlPlanePlugin } from '@floway-dev/upstream-custom-control-plane';
import { kimiCodeControlPlanePlugin } from '@floway-dev/upstream-kimi-code-control-plane';
import { ollamaControlPlanePlugin } from '@floway-dev/upstream-ollama-control-plane';
import { vertexControlPlanePlugin } from '@floway-dev/upstream-vertex-control-plane';

// Single composition manifest for every built-in upstream package. Adding a
// new upstream to the server requires only registering its control-plane
// plugin here; runtime registration, data-plane dispatch, model discovery,
// scheduled probes, CRUD serialization, backup/restore, and vendor action
// routes wire themselves from this tuple.
export const BUILTIN_UPSTREAM_PLUGINS = [
  copilotControlPlanePlugin,
  customControlPlanePlugin,
  azureControlPlanePlugin,
  vertexControlPlanePlugin,
  chatgptControlPlanePlugin,
  claudeCodeControlPlanePlugin,
  kimiCodeControlPlanePlugin,
  ollamaControlPlanePlugin,
] as const;

for (const plugin of BUILTIN_UPSTREAM_PLUGINS) {
  upstreamRegistry.register(plugin.runtime);
}
