import type { FlagDefaults, UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';
import { azureUpstreamPlugin } from '@floway-dev/upstream-azure';
import { chatgptUpstreamPlugin } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamPlugin } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamPlugin } from '@floway-dev/upstream-copilot';
import { customUpstreamPlugin } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamPlugin } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamPlugin } from '@floway-dev/upstream-ollama';

export const upstreamPluginsByKind: Readonly<Record<UpstreamKind, UpstreamPlugin>> = {
  copilot: copilotUpstreamPlugin,
  custom: customUpstreamPlugin,
  azure: azureUpstreamPlugin,
  chatgpt: chatgptUpstreamPlugin,
  'claude-code': claudeCodeUpstreamPlugin,
  'kimi-code': kimiCodeUpstreamPlugin,
  ollama: ollamaUpstreamPlugin,
};

export const upstreamPluginsMap: ReadonlyMap<UpstreamKind, UpstreamPlugin> = new Map(
  Object.entries(upstreamPluginsByKind) as [UpstreamKind, UpstreamPlugin][],
);

export const flagDefaultsForKind = (kind: UpstreamKind): FlagDefaults =>
  upstreamPluginsByKind[kind].defaultFlags;
