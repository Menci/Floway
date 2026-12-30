import type {
  DeclaredServerContribution,
  PluginContributionDescriptor,
  PluginDiagnosticItem,
  PluginLeaseRequirements,
  PluginManifest,
  PluginServerContext,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';

export type {
  DeclaredServerContribution,
  PluginContributionDescriptor,
};

export type ContributionUpdateValidationResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly error: string;
    readonly inUse: readonly PluginUsageRef[];
  };

export interface ContributionActivationSummary {
  readonly hasDeclaredContributions: boolean;
  readonly hasActiveContributions: boolean;
  readonly hasErrors: boolean;
  readonly overlayChanged: boolean;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface ContributionSetupSession {
  attachContext(ctx: PluginServerContext & Record<string, unknown>): void;
  preflight(): ContributionActivationSummary;
  activate(): ContributionActivationSummary;
}

export interface PluginManifestEntry {
  readonly id: string;
  readonly manifest: PluginManifest;
}

export interface PluginContributionDriver<TRepo = Repo> {
  readonly type: string;
  inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: TRepo,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>>;
  validateUpdate(
    nextManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): ContributionUpdateValidationResult;
  createSetupSession(
    pluginId: string,
    manifest: PluginManifest,
  ): ContributionSetupSession;
  deactivate(pluginId: string): boolean;
  commitChanges(): void;
  onPluginUpdated?(
    pluginId: string,
    nextManifest: PluginManifest,
    repo: TRepo,
  ): Promise<void>;
  onPluginUninstalled?(
    pluginId: string,
    repo: TRepo,
  ): Promise<void>;
  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    repo: TRepo,
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]>;
  listDeclaredContributions?(manifest: PluginManifest): readonly PluginContributionDescriptor[];
}
