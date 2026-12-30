import type { Hono } from 'hono';

import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import type {
  PluginDiagnosticItem,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

// Widen Hono's Env, Schema, and BasePath generics so plugins using plain
// `new Hono()` (only `hono`) and plugins typing `AuthVars` from
// `@floway-dev/gateway-runtime` are both accepted.
type PluginControlRoutesApp = Hono<any, any, any>;
export type PluginControlRoutesFactory = () => PluginControlRoutesApp;

export interface PluginControlRoutesRegistry {
  get(pluginId: string): PluginControlRoutesFactory | undefined;
  set(pluginId: string, factory: PluginControlRoutesFactory): boolean;
  delete(pluginId: string): boolean;
  subscribe(listener: () => void): () => void;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const createPluginControlRoutesRegistry = (): PluginControlRoutesRegistry => {
  const entries = new Map<string, PluginControlRoutesFactory>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  return {
    get: pluginId => entries.get(pluginId),
    set(pluginId, factory) {
      if (entries.get(pluginId) === factory) return false;
      entries.set(pluginId, factory);
      notify();
      return true;
    },
    delete(pluginId) {
      if (!entries.delete(pluginId)) return false;
      notify();
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

const isHonoInstance = (value: unknown): value is PluginControlRoutesApp =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { fetch?: unknown }).fetch === 'function'
  && Array.isArray((value as { routes?: unknown }).routes);

const validateControlRoutesFactory = (
  pluginId: string,
  factory: PluginControlRoutesFactory,
): PluginDiagnosticItem | null => {
  try {
    const subApp = factory();
    if (!isHonoInstance(subApp)) {
      throw new Error('registerControlRoutes() factory must return a Hono instance');
    }
    return null;
  } catch (error) {
    const detail = errorMessage(error);
    return {
      side: 'server',
      severity: 'error',
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      message: `Plugin "${pluginId}" control routes failed initialization: ${detail}`,
      detail,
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
    const declared = manifest.contributions.controlRoutes !== undefined;
    let factory: PluginControlRoutesFactory | null = null;
    const registry = this.registry;

    const stage = (): {
      readonly validFactory: PluginControlRoutesFactory | null;
      readonly diagnostics: readonly PluginDiagnosticItem[];
    } => {
      if (!declared) {
        return { validFactory: null, diagnostics: [] };
      }

      if (factory === null) {
        return {
          validFactory: null,
          diagnostics: [{
            side: 'server',
            severity: 'error',
            code: 'SETUP_THROW',
            message: `Plugin "${pluginId}" declared contributions.controlRoutes in manifest.json but did not call registerControlRoutes() during setup().`,
            detail: 'controlRoutes',
          }],
        };
      }

      const validationDiag = validateControlRoutesFactory(pluginId, factory);
      if (validationDiag !== null) {
        return { validFactory: null, diagnostics: [validationDiag] };
      }

      return { validFactory: factory, diagnostics: [] };
    };

    const toSummary = (
      staged: ReturnType<typeof stage>,
      overlayChanged: boolean,
    ): ContributionActivationSummary => ({
      hasDeclaredContributions: declared,
      hasActiveContributions: staged.validFactory !== null,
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
        const overlayChanged = staged.validFactory !== null
          ? registry.set(pluginId, staged.validFactory)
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
