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
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  snapshotBuiltinsForTesting(): readonly T[];
  replaceAllBuiltinsForTesting(next: readonly T[]): readonly T[];
}

interface OverlayEntry<T> {
  readonly pluginId: string;
  readonly registration: T;
}

const sameOverlay = <T extends { readonly kind: UpstreamKind }>(
  previous: Map<UpstreamKind, T> | undefined,
  next: Map<UpstreamKind, T>,
): boolean => {
  if (previous === undefined || previous.size !== next.size) return false;
  const previousEntries = previous.entries();
  for (const [kind, registration] of next) {
    const entry = previousEntries.next();
    if (entry.done || entry.value[0] !== kind || entry.value[1] !== registration) return false;
  }
  return true;
};

export const createLayeredUpstreamStore = <T extends { readonly kind: UpstreamKind }>(
  labels: LayeredUpstreamStoreLabels,
): LayeredUpstreamStore<T> => {
  const builtins = new Map<UpstreamKind, T>();
  const pluginOverlays = new Map<string, Map<UpstreamKind, T>>();
  const overlayByKind = new Map<UpstreamKind, OverlayEntry<T>>();
  const listeners = new Set<() => void>();
  let version = 0;

  const bumpVersion = (): void => {
    version += 1;
    for (const listener of [...listeners]) {
      listener();
    }
  };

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

  const listResolved = (): T[] => {
    const resolved: T[] = [];
    for (const [kind, builtin] of builtins) {
      resolved.push(overlayByKind.get(kind)?.registration ?? builtin);
    }
    for (const overlay of pluginOverlays.values()) {
      for (const [kind, registration] of overlay) {
        if (!builtins.has(kind)) resolved.push(registration);
      }
    }
    return resolved;
  };

  const get = (kind: UpstreamKind): T | undefined =>
    overlayByKind.get(kind)?.registration ?? builtins.get(kind);

  return {
    registerBuiltin(registration) {
      if (!insertInto(builtins, registration)) return false;
      bumpVersion();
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
      return overlayByKind.has(kind) || builtins.has(kind);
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
        const existingOwner = overlayByKind.get(registration.kind);
        if (existingOwner !== undefined && existingOwner.pluginId !== pluginId) {
          throw new Error(
            `${labels.entryLabel} "${registration.kind}" from plugin "${pluginId}" conflicts with plugin "${existingOwner.pluginId}"`,
          );
        }
        staged.set(registration.kind, registration);
      }
      const previous = pluginOverlays.get(pluginId);
      if (staged.size === 0) {
        if (previous === undefined) return false;
        for (const kind of previous.keys()) {
          overlayByKind.delete(kind);
        }
        pluginOverlays.delete(pluginId);
        bumpVersion();
        return true;
      }
      if (sameOverlay(previous, staged)) return false;
      if (previous !== undefined) {
        for (const kind of previous.keys()) {
          overlayByKind.delete(kind);
        }
      }
      pluginOverlays.set(pluginId, staged);
      for (const [kind, registration] of staged) {
        overlayByKind.set(kind, { pluginId, registration });
      }
      bumpVersion();
      return true;
    },
    clearPluginOverlay(pluginId) {
      const previous = pluginOverlays.get(pluginId);
      if (previous === undefined) return false;
      for (const kind of previous.keys()) {
        overlayByKind.delete(kind);
      }
      pluginOverlays.delete(pluginId);
      bumpVersion();
      return true;
    },
    clearOverlays() {
      if (pluginOverlays.size === 0) return false;
      pluginOverlays.clear();
      overlayByKind.clear();
      bumpVersion();
      return true;
    },
    getPluginOwner(kind) {
      return overlayByKind.get(kind)?.pluginId ?? null;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion() {
      return version;
    },
    snapshotBuiltinsForTesting() {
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
      overlayByKind.clear();
      for (const [kind, registration] of staged) {
        builtins.set(kind, registration);
      }
      bumpVersion();
      return previous;
    },
  };
};
