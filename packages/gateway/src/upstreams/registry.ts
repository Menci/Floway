import { findMountedUpstreamPlugin } from '../data-plane/pipelines/common/lib/plugins.ts';
import type { FlagDefaults, UpstreamKind, UpstreamModule } from '@floway-dev/upstream';
import { azureUpstreamModule } from '@floway-dev/upstream-azure';
import { chatgptUpstreamModule } from '@floway-dev/upstream-chatgpt';
import { claudeCodeUpstreamModule } from '@floway-dev/upstream-claude-code';
import { copilotUpstreamModule } from '@floway-dev/upstream-copilot';
import { customUpstreamModule } from '@floway-dev/upstream-custom';
import { kimiCodeUpstreamModule } from '@floway-dev/upstream-kimi-code';
import { ollamaUpstreamModule } from '@floway-dev/upstream-ollama';

const upstreamsByKind: Record<UpstreamKind, UpstreamModule> = {
  copilot: copilotUpstreamModule,
  custom: customUpstreamModule,
  azure: azureUpstreamModule,
  chatgpt: chatgptUpstreamModule,
  'claude-code': claudeCodeUpstreamModule,
  'kimi-code': kimiCodeUpstreamModule,
  ollama: ollamaUpstreamModule,
};

export const getUpstreamModule = (kind: UpstreamKind): UpstreamModule =>
  findMountedUpstreamPlugin(kind) ?? upstreamsByKind[kind];

export const flagDefaultsForKind = (kind: UpstreamKind): FlagDefaults =>
  getUpstreamModule(kind).defaultFlags;
