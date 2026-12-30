import type { PluginLocalizedText } from './localized-text.ts';

export interface PluginContributionDescriptor {
  readonly id: string;
  readonly displayName: PluginLocalizedText;
}

export interface DeclaredServerContribution extends PluginContributionDescriptor {
  readonly pluginId: string;
}
