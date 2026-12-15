import { upstreamRegistry } from '@floway-dev/upstream';
import { azureControlPlaneRegistration } from '@floway-dev/upstream-azure-control-plane';
import { chatgptControlPlaneRegistration, chatgptModelSupportsDisabledReasoning } from '@floway-dev/upstream-chatgpt-control-plane';
import { claudeCodeControlPlaneRegistration } from '@floway-dev/upstream-claude-code-control-plane';
import { copilotControlPlaneRegistration } from '@floway-dev/upstream-copilot-control-plane';
import { customControlPlaneRegistration } from '@floway-dev/upstream-custom-control-plane';
import { kimiCodeControlPlaneRegistration } from '@floway-dev/upstream-kimi-code-control-plane';
import { ollamaControlPlaneRegistration } from '@floway-dev/upstream-ollama-control-plane';
import { vertexControlPlaneRegistration } from '@floway-dev/upstream-vertex-control-plane';

// Single composition manifest for every built-in upstream package. Adding a
// new upstream to the server requires only adding its control-plane
// registration here; runtime registration, data-plane dispatch, model
// discovery, scheduled probes, CRUD serialization, backup/restore, and vendor
// action routes wire themselves from this tuple.
export const BUILTIN_UPSTREAM_REGISTRATIONS = [
  copilotControlPlaneRegistration,
  customControlPlaneRegistration,
  azureControlPlaneRegistration,
  vertexControlPlaneRegistration,
  chatgptControlPlaneRegistration,
  claudeCodeControlPlaneRegistration,
  kimiCodeControlPlaneRegistration,
  ollamaControlPlaneRegistration,
] as const;

for (const registration of BUILTIN_UPSTREAM_REGISTRATIONS) {
  upstreamRegistry.register(registration.runtime);
}

// Only the owning upstream can interpret its private model data.
export const disabledReasoningReaders = { [chatgptControlPlaneRegistration.kind]: chatgptModelSupportsDisabledReasoning };
