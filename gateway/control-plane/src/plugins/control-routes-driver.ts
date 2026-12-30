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

// Accept any Hono sub-app regardless of Env / Schema / BasePath generics so
// standard-tier plugins can return `new Hono().get(...)` without importing
// `@floway-dev/gateway-runtime`, while internal-tier plugins returning
// `new Hono<{ Variables: AuthVars }>()` are also accepted.
export type PluginControlRoutesApp = Hono<any, any, any>;
export type PluginControlRoutesFactory = () => PluginControlRoutesApp;

export interface PluginControlRoutesRegistry {
  get(pluginId: string): PluginControlRoutesFactory | undefined;
  has(pluginId: string): boolean;
  set(pluginId: string, factory: PluginControlRoutesFactory): boolean;
  delete(pluginId: string): boolean;
  clear(): boolean;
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
    has: pluginId => entries.has(pluginId),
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
    clear() {
      if (entries.size === 0) return false;
      entries.clear();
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

    const evaluate = (apply: boolean): ContributionActivationSummary => {
      if (!declared) {
        const overlayChanged = apply ? registry.delete(pluginId) : false;
        return {
          hasDeclaredContributions: false,
          hasActiveContributions: false,
          hasErrors: false,
          overlayChanged,
          diagnostics: [],
        };
      }

      if (factory === null) {
        const overlayChanged = apply ? registry.delete(pluginId) : false;
        return {
          hasDeclaredContributions: true,
          hasActiveContributions: false,
          hasErrors: true,
          overlayChanged,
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
        const overlayChanged = apply ? registry.delete(pluginId) : false;
        return {
          hasDeclaredContributions: true,
          hasActiveContributions: false,
          hasErrors: true,
          overlayChanged,
          diagnostics: [validationDiag],
        };
      }

      const overlayChanged = apply ? registry.set(pluginId, factory) : false;
      return {
        hasDeclaredContributions: true,
        hasActiveContributions: true,
        hasErrors: false,
        overlayChanged,
        diagnostics: [],
      };
    };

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
      preflight: () => evaluate(false),
      activate: () => evaluate(true),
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
