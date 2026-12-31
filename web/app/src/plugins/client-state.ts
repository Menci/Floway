import { useSyncExternalStore } from 'react';

import {
  arePluginDiagnosticsEqual,
  mergePluginDiagnostics,
  type PluginDiagnosticItem,
  type PluginServerStatus,
} from '@floway-dev/gateway-plugins-shared';

export type WebPluginClientStatus = 'loaded' | 'incompatible' | 'failed';

export interface WebPluginClientEntryState {
  readonly pluginId: string;
  readonly sha256: string | null;
  readonly status: WebPluginClientStatus;
  readonly serverStatus: PluginServerStatus | null;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface WebPluginClientState {
  readonly synced: boolean;
  readonly syncError: string | null;
  readonly plugins: Readonly<Record<string, WebPluginClientEntryState>>;
}

const INITIAL_STATE: WebPluginClientState = { synced: false, syncError: null, plugins: {} };
const listeners = new Set<() => void>();
let currentState: WebPluginClientState = INITIAL_STATE;

const emit = (): void => {
  for (const listener of [...listeners]) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const getWebPluginClientState = (): WebPluginClientState => currentState;

export const useWebPluginClientState = (): WebPluginClientState =>
  useSyncExternalStore(subscribe, getWebPluginClientState, getWebPluginClientState);

export const isSameWebPluginClientEntry = (
  left: WebPluginClientEntryState | undefined,
  right: WebPluginClientEntryState,
): boolean =>
  left !== undefined
  && left.pluginId === right.pluginId
  && left.sha256 === right.sha256
  && left.status === right.status
  && left.serverStatus === right.serverStatus
  && arePluginDiagnosticsEqual(left.diagnostics, right.diagnostics);

export const commitWebPluginClientState = (patch: Partial<WebPluginClientState>): void => {
  const synced = patch.synced ?? currentState.synced;
  const syncError = patch.syncError !== undefined ? patch.syncError : currentState.syncError;
  const plugins = patch.plugins ?? currentState.plugins;
  if (synced === currentState.synced && syncError === currentState.syncError && plugins === currentState.plugins) return;
  currentState = { synced, syncError, plugins };
  emit();
};

export const setWebPluginClientEntry = (entry: WebPluginClientEntryState): WebPluginClientEntryState => {
  if (!isSameWebPluginClientEntry(currentState.plugins[entry.pluginId], entry)) {
    commitWebPluginClientState({ plugins: { ...currentState.plugins, [entry.pluginId]: entry } });
  }
  return currentState.plugins[entry.pluginId]!;
};

export const deleteWebPluginClientEntry = (pluginId: string): void => {
  if (!Object.hasOwn(currentState.plugins, pluginId)) return;
  const { [pluginId]: _removed, ...rest } = currentState.plugins;
  commitWebPluginClientState({ plugins: rest });
};

export const retainWebPluginClientEntries = (keepIds: ReadonlySet<string>): void => {
  if (Object.keys(currentState.plugins).every(id => keepIds.has(id))) return;
  commitWebPluginClientState({
    plugins: Object.fromEntries(Object.entries(currentState.plugins).filter(([id]) => keepIds.has(id))),
  });
};

export const recordWebPluginClientDiagnostic = (
  pluginId: string,
  diagnostic: PluginDiagnosticItem,
): void => {
  const existing = currentState.plugins[pluginId];
  const existingDiagnostics = existing?.diagnostics ?? [];
  const diagnostics = mergePluginDiagnostics(existingDiagnostics, [diagnostic]);
  if (diagnostics.length === existingDiagnostics.length) return;
  setWebPluginClientEntry({
    pluginId,
    sha256: existing?.sha256 ?? null,
    status: diagnostic.severity === 'error' ? 'failed' : (existing?.status ?? 'loaded'),
    serverStatus: existing?.serverStatus ?? null,
    diagnostics,
  });
};

export const resetWebPluginClientStateForTesting = (): void => {
  currentState = INITIAL_STATE;
  emit();
};
