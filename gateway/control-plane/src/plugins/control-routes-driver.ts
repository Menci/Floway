import type { Hono } from 'hono';

import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import type {
  PluginControlRoutesAuthPolicy,
  PluginDiagnosticItem,
  PluginLeaseRequirements,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

// Widen Hono's Env, Schema, and BasePath generics so plugins using plain
// `new Hono()` and plugins typing `PluginControlRoutesVars` are both accepted.
export type PluginControlRoutesApp = Hono<any, any, any>;

export interface PluginControlRoutesEntry {
  readonly app: PluginControlRoutesApp;
  readonly auth: PluginControlRoutesAuthPolicy;
}

const isHonoInstance = (value: unknown): value is PluginControlRoutesApp =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { fetch?: unknown }).fetch === 'function'
  && Array.isArray((value as { routes?: unknown }).routes);

interface StagedControlRoutesResult {
  readonly entry: PluginControlRoutesEntry | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export class ControlRoutesPluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'controlRoutes' as const;
  private readonly entries = new Map<string, PluginControlRoutesEntry>();

  get(pluginId: string): PluginControlRoutesEntry | undefined {
    return this.entries.get(pluginId);
  }

  inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usage = new Map<string, readonly PluginUsageRef[]>();
    for (const pluginId of manifests.keys()) {
      usage.set(pluginId, []);
    }
    return Promise.resolve(usage);
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const declaredConfig = manifest.contributions.controlRoutes;
    const declared = declaredConfig !== undefined;
    let registeredApp: PluginControlRoutesApp | null = null;
    const entries = this.entries;

    const stage = (): StagedControlRoutesResult => {
      if (!declared) {
        return { entry: null, diagnostics: [] };
      }

      if (registeredApp === null) {
        return {
          entry: null,
          diagnostics: [{
            side: 'server',
            severity: 'error',
            code: 'SETUP_THROW',
            message: `Plugin "${pluginId}" declared contributions.controlRoutes in manifest.json but did not call registerControlRoutes() during setup().`,
            detail: 'controlRoutes',
          }],
        };
      }

      return {
        entry: { app: registeredApp, auth: declaredConfig.auth },
        diagnostics: [],
      };
    };

    const toSummary = (
      staged: StagedControlRoutesResult,
      overlayChanged: boolean,
    ): ContributionActivationSummary => ({
      hasDeclaredContributions: declared,
      hasActiveContributions: staged.entry !== null,
      hasErrors: staged.diagnostics.length > 0,
      overlayChanged,
      diagnostics: staged.diagnostics,
    });

    return {
      attachContext(ctx) {
        ctx.registerControlRoutes = (app: PluginControlRoutesApp) => {
          if (!declared) {
            throw new Error(
              `Plugin "${pluginId}" called registerControlRoutes() without declaring contributions.controlRoutes in manifest.json.`,
            );
          }
          if (registeredApp !== null) {
            throw new Error(
              `Plugin "${pluginId}" called registerControlRoutes() more than once during setup().`,
            );
          }
          if (!isHonoInstance(app)) {
            throw new Error(
              `Plugin "${pluginId}" registerControlRoutes() expects a Hono instance.`,
            );
          }
          registeredApp = app;
        };
      },
      preflight: () => toSummary(stage(), false),
      activate() {
        const staged = stage();
        let overlayChanged: boolean;
        if (staged.entry !== null) {
          const existing = entries.get(pluginId);
          overlayChanged =
            existing === undefined
            || existing.app !== staged.entry.app
            || existing.auth !== staged.entry.auth;
          entries.set(pluginId, staged.entry);
        } else {
          overlayChanged = entries.delete(pluginId);
        }
        return toSummary(staged, overlayChanged);
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return this.entries.delete(pluginId);
  }

  commitChanges(): void {}

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    const requested = requirements?.[this.type];
    if (requested === undefined || requested.length === 0) {
      return Promise.resolve([]);
    }
    const targetIds = new Set(requested);
    return Promise.resolve(
      records
        .filter(record => record.manifest.contributions.controlRoutes !== undefined && targetIds.has(record.id))
        .map(record => record.id),
    );
  }
}
