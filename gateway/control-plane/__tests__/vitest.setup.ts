import '../../runtime/__tests__/vitest.setup.ts';
import { upstreamRegistry } from '@floway-dev/upstream';
import { azureControlPlanePlugin } from '@floway-dev/upstream-azure-control-plane';
import { chatgptControlPlanePlugin } from '@floway-dev/upstream-chatgpt-control-plane';
import { claudeCodeControlPlanePlugin } from '@floway-dev/upstream-claude-code-control-plane';
import { copilotControlPlanePlugin } from '@floway-dev/upstream-copilot-control-plane';
import { customControlPlanePlugin } from '@floway-dev/upstream-custom-control-plane';
import { kimiCodeControlPlanePlugin } from '@floway-dev/upstream-kimi-code-control-plane';
import { ollamaControlPlanePlugin } from '@floway-dev/upstream-ollama-control-plane';
import { vertexControlPlanePlugin } from '@floway-dev/upstream-vertex-control-plane';

for (const plugin of [
  copilotControlPlanePlugin,
  customControlPlanePlugin,
  azureControlPlanePlugin,
  vertexControlPlanePlugin,
  chatgptControlPlanePlugin,
  claudeCodeControlPlanePlugin,
  kimiCodeControlPlanePlugin,
  ollamaControlPlanePlugin,
]) {
  upstreamRegistry.register(plugin.runtime);
}
