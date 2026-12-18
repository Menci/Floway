import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  assertUpstreamKind,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
  type UpstreamRecord,
} from '@floway-dev/upstream-shared';

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

// Complete upstream registration for one `UpstreamKind`: static pipeline map
// for data-plane dispatch plus management hooks (`defaultOptions`, `catalogMode`,
// `getModels`, optional `runScheduledTask`).
export interface UpstreamRegistration {
  readonly kind: UpstreamKind;
  readonly defaultOptions: UpstreamOptionDefaults;
  readonly catalogMode: UpstreamCatalogMode;
  readonly requiresNetworkForModels?: (record: Pick<UpstreamRecord, 'kind' | 'config'>) => boolean;
  readonly sameRemoteConnection?: (previous: UpstreamRecord, next: UpstreamRecord) => boolean;
  readonly pipelines: UpstreamPipelineMap;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly projectManualModels?: (record: UpstreamRecord, manualModels: readonly UpstreamModelConfig[]) => readonly UpstreamModel[];
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}

export interface UpstreamRegistry {
  register(registration: UpstreamRegistration): void;
  get(kind: UpstreamKind): UpstreamRegistration;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  list(): readonly UpstreamRegistration[];
  setPluginOverlay(pluginId: string, registrations: readonly UpstreamRegistration[]): void;
  clearPluginOverlay(pluginId: string): void;
  getPluginOwner(kind: string): string | null;
  replaceAllForTesting(next: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const builtins = new Map<UpstreamKind, UpstreamRegistration>();
const pluginOverlays = new Map<string, Map<UpstreamKind, UpstreamRegistration>>();

const insertRegistration = (
  target: Map<UpstreamKind, UpstreamRegistration>,
  registration: UpstreamRegistration,
): void => {
  assertUpstreamKind(registration.kind);
  const existing = target.get(registration.kind);
  if (existing === registration) return;
  if (existing !== undefined) {
    throw new Error(`Upstream kind "${registration.kind}" is already registered in upstreamRegistry`);
  }
  target.set(registration.kind, registration);
};

const findPluginOverlay = (kind: string): { readonly pluginId: string; readonly registration: UpstreamRegistration } | null => {
  for (const [pluginId, overlay] of pluginOverlays) {
    const registration = overlay.get(kind);
    if (registration !== undefined) return { pluginId, registration };
  }
  return null;
};

export const upstreamRegistry: UpstreamRegistry = {
  register(registration) {
    insertRegistration(builtins, registration);
  },
  get(kind) {
    const pluginMatch = findPluginOverlay(kind);
    if (pluginMatch !== null) return pluginMatch.registration;
    const registration = builtins.get(kind);
    if (registration === undefined) {
      throw new Error(`Upstream kind "${kind}" is not registered in upstreamRegistry`);
    }
    return registration;
  },
  has(kind) {
    return findPluginOverlay(kind) !== null || builtins.has(kind);
  },
  isBuiltin(kind) {
    return builtins.has(kind);
  },
  list() {
    const resolved: UpstreamRegistration[] = [];
    for (const [kind, builtin] of builtins) {
      resolved.push(findPluginOverlay(kind)?.registration ?? builtin);
    }
    for (const overlay of pluginOverlays.values()) {
      for (const [kind, registration] of overlay) {
        if (!builtins.has(kind)) resolved.push(registration);
      }
    }
    return resolved;
  },
  setPluginOverlay(pluginId, registrations) {
    if (pluginId.length === 0) {
      throw new Error('Plugin id must be non-empty when setting upstreamRegistry overlay');
    }
    const staged = new Map<UpstreamKind, UpstreamRegistration>();
    for (const registration of registrations) {
      assertUpstreamKind(registration.kind);
      if (staged.has(registration.kind)) {
        throw new Error(`Plugin "${pluginId}" registers duplicate upstream kind "${registration.kind}"`);
      }
      for (const [otherPluginId, otherOverlay] of pluginOverlays) {
        if (otherPluginId !== pluginId && otherOverlay.has(registration.kind)) {
          throw new Error(
            `Upstream kind "${registration.kind}" from plugin "${pluginId}" conflicts with plugin "${otherPluginId}"`,
          );
        }
      }
      staged.set(registration.kind, registration);
    }
    if (staged.size === 0) pluginOverlays.delete(pluginId);
    else pluginOverlays.set(pluginId, staged);
  },
  clearPluginOverlay(pluginId) {
    pluginOverlays.delete(pluginId);
  },
  getPluginOwner(kind) {
    return findPluginOverlay(kind)?.pluginId ?? null;
  },
  replaceAllForTesting(next) {
    const staged = new Map<UpstreamKind, UpstreamRegistration>();
    for (const registration of next) {
      insertRegistration(staged, registration);
    }
    const previous = [...builtins.values()];
    builtins.clear();
    pluginOverlays.clear();
    for (const [kind, registration] of staged) {
      builtins.set(kind, registration);
    }
    return previous;
  },
};

export const upstreamRequiresNetworkForModels = (
  record: Pick<UpstreamRecord, 'kind' | 'config'>,
): boolean => {
  const registration = upstreamRegistry.get(record.kind);
  return registration.requiresNetworkForModels
    ? registration.requiresNetworkForModels(record)
    : registration.catalogMode !== 'local-manual';
};
