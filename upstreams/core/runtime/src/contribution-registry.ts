export class UpstreamPluginDependencyUnavailableError extends Error {
  readonly contributionType: string;
  readonly contributionId: string;

  constructor(contributionType: string, contributionId: string, message?: string) {
    super(
      message
        ?? `Plugin contribution "${contributionId}" (${contributionType}) is not loaded (its owning plugin may be disabled or unavailable).`,
    );
    this.name = 'UpstreamPluginDependencyUnavailableError';
    this.contributionType = contributionType;
    this.contributionId = contributionId;
  }
}

export interface UpstreamContributionOverlayEntry<T> {
  readonly id: string;
  readonly value: T;
}

export interface RegisteredUpstreamContribution<T> {
  readonly pluginId: string;
  readonly id: string;
  readonly value: T;
}

export interface UpstreamContributionRegistry<T> {
  find(id: string): RegisteredUpstreamContribution<T> | undefined;
  setPluginOverlay(
    pluginId: string,
    entries: readonly UpstreamContributionOverlayEntry<T>[],
    sameValue?: (previous: T, next: T) => boolean,
  ): boolean;
  clearPluginOverlay(pluginId: string): boolean;
  resetForTesting(): void;
}

const sameOverlay = <T>(
  previous: ReadonlyMap<string, RegisteredUpstreamContribution<T>> | undefined,
  next: ReadonlyMap<string, RegisteredUpstreamContribution<T>>,
  sameValue: (previous: T, next: T) => boolean,
): boolean => {
  if (previous === undefined || previous.size !== next.size) return false;
  for (const [id, entry] of next) {
    const prev = previous.get(id);
    if (prev === undefined || !sameValue(prev.value, entry.value)) {
      return false;
    }
  }
  return true;
};

const createUpstreamContributionRegistry = <T>(namespace: string): UpstreamContributionRegistry<T> => {
  const overlaysByPlugin = new Map<string, Map<string, RegisteredUpstreamContribution<T>>>();
  const byId = new Map<string, RegisteredUpstreamContribution<T>>();

  const clearPluginOverlay = (pluginId: string): boolean => {
    const previous = overlaysByPlugin.get(pluginId);
    if (previous === undefined) return false;
    overlaysByPlugin.delete(pluginId);
    for (const id of previous.keys()) byId.delete(id);
    return true;
  };

  return {
    find: id => byId.get(id),
    setPluginOverlay(pluginId, entries, sameValue = Object.is) {
      const staged = new Map<string, RegisteredUpstreamContribution<T>>();
      for (const entry of entries) {
        if (staged.has(entry.id)) {
          throw new Error(`Plugin "${pluginId}" registers duplicate "${namespace}" contribution "${entry.id}".`);
        }
        const existing = byId.get(entry.id);
        if (existing !== undefined && existing.pluginId !== pluginId) {
          throw new Error(
            `"${namespace}" contribution "${entry.id}" conflicts with plugin "${existing.pluginId}".`,
          );
        }
        staged.set(entry.id, {
          pluginId,
          id: entry.id,
          value: entry.value,
        });
      }

      if (staged.size === 0) return clearPluginOverlay(pluginId);
      const previous = overlaysByPlugin.get(pluginId);
      if (sameOverlay(previous, staged, sameValue)) return false;

      if (previous !== undefined) {
        for (const id of previous.keys()) byId.delete(id);
      }
      overlaysByPlugin.set(pluginId, staged);
      for (const [id, entry] of staged) byId.set(id, entry);
      return true;
    },
    clearPluginOverlay,
    resetForTesting() {
      overlaysByPlugin.clear();
      byId.clear();
    },
  };
};

// Host-shared namespace registries live in `@floway-dev/upstream` so built-in
// packages and bundled upstream override plugins (which resolve it through
// `__flowayImport('@floway-dev/upstream')`) share the same runtime state.
const registriesByNamespace = new Map<string, UpstreamContributionRegistry<unknown>>();

export const getUpstreamContributionRegistry = <T>(namespace: string): UpstreamContributionRegistry<T> => {
  if (namespace.trim().length === 0) {
    throw new Error('Upstream contribution registry namespace must be a non-empty string.');
  }
  let registry = registriesByNamespace.get(namespace);
  if (registry === undefined) {
    registry = createUpstreamContributionRegistry<unknown>(namespace);
    registriesByNamespace.set(namespace, registry);
  }
  return registry as UpstreamContributionRegistry<T>;
};
