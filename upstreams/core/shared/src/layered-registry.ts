import { assertUpstreamKind, type UpstreamKind } from './record.ts';

export interface LayeredUpstreamStoreLabels {
  readonly entryLabel: string;
  readonly storeLabel: string;
}

export interface LayeredUpstreamStore<T extends { readonly kind: UpstreamKind }> {
  registerBuiltin(registration: T): boolean;
  get(kind: UpstreamKind): T | undefined;
  require(kind: UpstreamKind): T;
  has(kind: string): boolean;
  isBuiltin(kind: string): boolean;
  list(): readonly T[];
  kinds(): readonly UpstreamKind[];
  setPluginOverlay(pluginId: string, registrations: readonly T[]): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  clearOverlays(): boolean;
  getPluginOwner(kind: string): string | null;
  getVersion(): number;
  snapshotBuiltins(): readonly T[];
  replaceAllBuiltinsForTesting(next: readonly T[]): readonly T[];
}

export const createLayeredUpstreamStore = <T extends { readonly kind: UpstreamKind }>(
  labels: LayeredUpstreamStoreLabels,
): LayeredUpstreamStore<T> => {
  const builtins = new Map<UpstreamKind, T>();
  const pluginOverlays = new Map<string, Map<UpstreamKind, T>>();
  let version = 0;

  const insertInto = (target: Map<UpstreamKind, T>, registration: T): boolean => {
    assertUpstreamKind(registration.kind);
    const existing = target.get(registration.kind);
    if (existing === registration) return false;
    if (existing !== undefined) {
      throw new Error(`${labels.entryLabel} "${registration.kind}" is already registered in ${labels.storeLabel}`);
    }
    target.set(registration.kind, registration);
    return true;
  };

  const findPluginOverlay = (kind: string): { readonly pluginId: string; readonly registration: T } | null => {
    for (const [pluginId, overlay] of pluginOverlays) {
      const registration = overlay.get(kind);
      if (registration !== undefined) return { pluginId, registration };
    }
    return null;
  };

  const listResolved = (): T[] => {
    const resolved: T[] = [];
    for (const [kind, builtin] of builtins) {
      resolved.push(findPluginOverlay(kind)?.registration ?? builtin);
    }
    for (const overlay of pluginOverlays.values()) {
      for (const [kind, registration] of overlay) {
        if (!builtins.has(kind)) resolved.push(registration);
      }
    }
    return resolved;
  };

  const get = (kind: UpstreamKind): T | undefined =>
    findPluginOverlay(kind)?.registration ?? builtins.get(kind);

  return {
    registerBuiltin(registration) {
      if (!insertInto(builtins, registration)) return false;
      version += 1;
      return true;
    },
    get,
    require(kind) {
      const registration = get(kind);
      if (registration === undefined) {
        throw new Error(`${labels.entryLabel} "${kind}" is not registered in ${labels.storeLabel}`);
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
      return listResolved();
    },
    kinds() {
      return listResolved().map(registration => registration.kind);
    },
    setPluginOverlay(pluginId, registrations) {
      if (pluginId.length === 0) {
        throw new Error(`Plugin id must be non-empty when setting ${labels.storeLabel} overlay`);
      }
      const staged = new Map<UpstreamKind, T>();
      for (const registration of registrations) {
        assertUpstreamKind(registration.kind);
        if (staged.has(registration.kind)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate ${labels.entryLabel} "${registration.kind}"`);
        }
        for (const [otherPluginId, otherOverlay] of pluginOverlays) {
          if (otherPluginId !== pluginId && otherOverlay.has(registration.kind)) {
            throw new Error(
              `${labels.entryLabel} "${registration.kind}" from plugin "${pluginId}" conflicts with plugin "${otherPluginId}"`,
            );
          }
        }
        staged.set(registration.kind, registration);
      }
      if (staged.size === 0) {
        if (!pluginOverlays.delete(pluginId)) return false;
        version += 1;
        return true;
      }
      pluginOverlays.set(pluginId, staged);
      version += 1;
      return true;
    },
    clearPluginOverlay(pluginId) {
      if (!pluginOverlays.delete(pluginId)) return false;
      version += 1;
      return true;
    },
    clearOverlays() {
      if (pluginOverlays.size === 0) return false;
      pluginOverlays.clear();
      version += 1;
      return true;
    },
    getPluginOwner(kind) {
      return findPluginOverlay(kind)?.pluginId ?? null;
    },
    getVersion() {
      return version;
    },
    snapshotBuiltins() {
      return [...builtins.values()];
    },
    replaceAllBuiltinsForTesting(next) {
      const staged = new Map<UpstreamKind, T>();
      for (const registration of next) {
        insertInto(staged, registration);
      }
      const previous = [...builtins.values()];
      builtins.clear();
      pluginOverlays.clear();
      for (const [kind, registration] of staged) {
        builtins.set(kind, registration);
      }
      version += 1;
      return previous;
    },
  };
};
