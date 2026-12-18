import type {
  PluginBrokenContribution,
  PluginDiagnosticItem,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import type { AnyUpstreamControlPlaneRegistration } from '@floway-dev/upstream-control-plane';

export interface ServerPluginContext {
  readonly pluginId: string;
  readonly registerUpstream: (registration: AnyUpstreamControlPlaneRegistration) => void;
}

export interface ServerPluginModule {
  readonly setup: (ctx: ServerPluginContext) => void | Promise<void>;
}

export interface CollectedPluginContributions {
  readonly upstreams: readonly AnyUpstreamControlPlaneRegistration[];
}

export interface ExtensionPointActivationInput {
  readonly pluginId: string;
  readonly manifest: PluginManifest;
  readonly contributions: CollectedPluginContributions;
  readonly dryRun?: boolean;
}

export interface ExtensionPointActivationResult {
  readonly declaredCount: number;
  readonly activeCount: number;
  readonly overridesBuiltins: readonly string[];
  readonly brokenContributions: readonly PluginBrokenContribution[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export type ExtensionPointUpgradeValidationResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly error: string;
    readonly inUse: readonly PluginUsageRef[];
  };

export interface ExtensionPointDriver {
  readonly type: string;
  inspectUsage(manifest: PluginManifest, repo: Pick<Repo, 'upstreams'>): Promise<readonly PluginUsageRef[]>;
  validateUpgrade(
    oldManifest: PluginManifest,
    newManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): ExtensionPointUpgradeValidationResult;
  activatePlugin(input: ExtensionPointActivationInput): ExtensionPointActivationResult;
  deactivatePlugin(pluginId: string): void;
}
