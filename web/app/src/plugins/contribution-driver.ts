import type {
  PluginDiagnosticItem,
  PluginWebRuntimeEntry,
} from '@floway-dev/gateway-plugins-shared';

export interface StagedPluginLocaleEntry {
  readonly language: string;
  readonly bundle: Readonly<Record<string, unknown>>;
  readonly overwrite: boolean;
}

export interface StagedPluginLocales {
  readonly entries: readonly StagedPluginLocaleEntry[];
  readonly englishBundle: Readonly<Record<string, unknown>> | null;
}

export interface WebPluginContributionDriver<TStaged = unknown> {
  readonly type: string;
  readonly createSetupContext: (
    pluginId: string,
    entry: PluginWebRuntimeEntry,
  ) => {
    readonly contextMethods: Readonly<Record<string, unknown>>;
    readonly staged: TStaged;
  };
  readonly commitPlugin: (
    pluginId: string,
    entry: PluginWebRuntimeEntry,
    staged: TStaged,
    locales: StagedPluginLocales,
  ) => void;
  readonly clearPlugin: (pluginId: string) => void;
  readonly markDegraded: (
    pluginId: string,
    entry: PluginWebRuntimeEntry,
    diagnostics: readonly PluginDiagnosticItem[],
  ) => void;
  readonly syncMetadata: (pluginId: string, entry: PluginWebRuntimeEntry) => void;
  readonly handleLanguageChange: (
    pluginId: string,
    language: string,
    bundle: Readonly<Record<string, unknown>>,
    overwrite: boolean,
  ) => void;
  readonly findMissingIds: (ids: readonly string[]) => readonly string[];
  readonly registerUnknownDegradedFallback: (id: string) => void;
  readonly resetForTesting: () => void;
}
