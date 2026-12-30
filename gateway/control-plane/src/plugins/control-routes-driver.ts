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
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

// Widen Hono's Env, Schema, and BasePath generics so plugins using plain
// `new Hono()` and plugins typing `PluginControlRoutesVars` are both accepted.
export type PluginControlRoutesApp = Hono<any, any, any>;
export type PluginControlRoutesFactory = () => PluginControlRoutesApp;

export interface PluginControlRoutesEntry {
  readonly app: PluginControlRoutesApp;
  readonly auth: PluginControlRoutesAuthPolicy;
}

export interface PluginControlRoutesRegistry {
  get(pluginId: string): PluginControlRoutesEntry | undefined;
  set(pluginId: string, entry: PluginControlRoutesEntry): boolean;
  delete(pluginId: string): boolean;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const createPluginControlRoutesRegistry = (): PluginControlRoutesRegistry => {
  const entries = new Map<string, PluginControlRoutesEntry>();

  return {
    get: pluginId => entries.get(pluginId),
    set(pluginId, entry) {
      const existing = entries.get(pluginId);
      if (existing !== undefined && existing.app === entry.app && existing.auth === entry.auth) {
        return false;
      }
      entries.set(pluginId, entry);
      return true;
    },
    delete: pluginId => entries.delete(pluginId),
  };
};

const isHonoInstance = (value: unknown): value is PluginControlRoutesApp =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { fetch?: unknown }).fetch === 'function'
  && Array.isArray((value as { routes?: unknown }).routes);

type StagedControlRoutesResult =
  | { readonly entry: PluginControlRoutesEntry | null; readonly diagnostics: readonly PluginDiagnosticItem[] };

const instantiateControlRoutesApp = (
  pluginId: string,
  factory: PluginControlRoutesFactory,
  auth: PluginControlRoutesAuthPolicy,
): StagedControlRoutesResult => {
  try {
    const app = factory();
    if (!isHonoInstance(app)) {
      throw new Error('registerControlRoutes() factory must return a Hono instance');
    }
    return { entry: { app, auth }, diagnostics: [] };
  } catch (error) {
    const detail = errorMessage(error);
    return {
      entry: null,
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        message: `Plugin "${pluginId}" control routes failed initialization: ${detail}`,
        detail,
      }],
    };
  }
};

export class ControlRoutesPluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'controlRoutes' as const;

  constructor(private readonly registry: PluginControlRoutesRegistry) {}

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
    let factory: PluginControlRoutesFactory | null = null;
    const registry = this.registry;

    const stage = (): StagedControlRoutesResult => {
      if (!declared) {
        return { entry: null, diagnostics: [] };
      }

      if (factory === null) {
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

      return instantiateControlRoutesApp(pluginId, factory, declaredConfig.auth);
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
        ctx.registerControlRoutes = (nextFactory: PluginControlRoutesFactory) => {
          if (!declared) {
            throw new Error(
              `Plugin "${pluginId}" called registerControlRoutes() without declaring contributions.controlRoutes in manifest.json.`,
            );
          }
          if (factory !== null) {
            throw new Error(
              `Plugin "${pluginId}" called registerControlRoutes() more than once during setup().`,
            );
          }
          if (typeof nextFactory !== 'function') {
            throw new Error(
              `Plugin "${pluginId}" registerControlRoutes() expects a factory function returning a Hono instance.`,
            );
          }
          factory = nextFactory;
        };
      },
      preflight: () => toSummary(stage(), false),
      activate() {
        const staged = stage();
        const overlayChanged = staged.entry !== null
          ? registry.set(pluginId, staged.entry)
          : registry.delete(pluginId);
        return toSummary(staged, overlayChanged);
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return this.registry.delete(pluginId);
  }

  commitChanges(): void {}

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: Readonly<Record<string, readonly string[]>>,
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
