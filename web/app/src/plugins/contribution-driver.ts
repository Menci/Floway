import type {
  PluginDiagnosticItem,
  PluginWebRuntimeEntry,
} from '@floway-dev/gateway-plugins-shared';

export interface StagedPluginLocaleEntry {
  readonly language: string;
  readonly bundle: Readonly<Record<string, unknown>>;
  readonly overwrite: boolean;
}

export interface WebPluginContributionSetupSession {
  readonly contextMethods: Readonly<Record<string, unknown>>;
  readonly commit: (locales: readonly StagedPluginLocaleEntry[]) => void;
}

export interface WebPluginContributionDriver {
  readonly type: string;
  readonly syncPolicy: 'eager' | 'on-demand';
  readonly createSetupSession: (
    pluginId: string,
    entry: PluginWebRuntimeEntry,
  ) => WebPluginContributionSetupSession;
  readonly clearPlugin: (pluginId: string) => void;
  readonly markDegraded: (
    pluginId: string,
    entry: PluginWebRuntimeEntry,
    diagnostics: readonly PluginDiagnosticItem[],
  ) => void;
  readonly handleLanguageChange: (
    pluginId: string,
    language: string,
    bundle: Readonly<Record<string, unknown>>,
    overwrite: boolean,
  ) => void;
  readonly hasContributions: (entry: PluginWebRuntimeEntry) => boolean;
  readonly declaresAnyId: (entry: PluginWebRuntimeEntry, ids: ReadonlySet<string>) => boolean;
  readonly findMissingIds: (ids: readonly string[]) => readonly string[];
  readonly registerUnknownDegradedFallback: (id: string) => void;
  readonly resetForTesting: () => void;
}
