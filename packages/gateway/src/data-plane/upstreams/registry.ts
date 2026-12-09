import type { FlagDefaults, UpstreamDescriptor, UpstreamKind } from '@floway-dev/upstream';
import { azureUpstreamPlugin } from '@floway-dev/upstream-azure';
import { chatgptUpstreamPlugin } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamPlugin } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamPlugin } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamPlugin } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamPlugin } from '@floway-dev/upstream-ollama';
import { vertexUpstreamPlugin } from '@floway-dev/upstream-vertex';

// Exposes only the non-pipeline `UpstreamDescriptor` surface (`defaultFlags`,
// `getModels`, `runScheduledTask`) to control-plane, scheduled maintenance,
// and model-refresh callers. Data-plane pipelines receive `UpstreamPlugin[]`
// opaquely via `createApp({ plugins })`.
const upstreamDescriptorsByKind: Record<UpstreamKind, UpstreamDescriptor> = {
  copilot: copilotUpstreamPlugin,
  custom: customUpstreamPlugin,
  azure: azureUpstreamPlugin,
  vertex: vertexUpstreamPlugin,
  chatgpt: chatgptUpstreamPlugin,
  'claude-code': claudeCodeUpstreamPlugin,
  'kimi-code': kimiCodeUpstreamPlugin,
  ollama: ollamaUpstreamPlugin,
};

export const getUpstreamDescriptor = (kind: UpstreamKind): UpstreamDescriptor =>
  upstreamDescriptorsByKind[kind];

export const flagDefaultsForKind = (kind: UpstreamKind): FlagDefaults =>
  upstreamDescriptorsByKind[kind].defaultFlags;
