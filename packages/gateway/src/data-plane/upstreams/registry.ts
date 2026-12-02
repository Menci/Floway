import { omitFlags, type FlagDefaults, type FlagId, type FlagOverrides, type Upstream, type UpstreamModule, type UpstreamKind, type UpstreamRecord } from '@floway-dev/upstream';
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

export const createUpstream = (record: UpstreamRecord): Upstream =>
  upstreamsByKind[record.kind].create({ ...record, flagOverrides: effectiveFlagOverrides(record) });

export const flagDefaultsForKind = (kind: UpstreamKind): FlagDefaults =>
  upstreamsByKind[kind].defaultFlags;

export const unavailableFlagsForKind = (kind: UpstreamKind): readonly FlagId[] =>
  upstreamsByKind[kind].unavailableFlags;

// The operator override layer with the kind's unavailable flags removed, so a
// stored override for one of them resolves to the kind's default.
export const effectiveFlagOverrides = (record: Pick<UpstreamRecord, 'kind' | 'flagOverrides'>): FlagOverrides =>
  omitFlags(record.flagOverrides, unavailableFlagsForKind(record.kind));
