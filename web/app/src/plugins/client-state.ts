import { useSyncExternalStore } from 'react';

import {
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

const listeners = new Set<() => void>();

let currentState: WebPluginClientState = {
  synced: false,
  syncError: null,
  plugins: {},
};

const emit = (): void => {
  for (const listener of [...listeners]) {
    listener();
  }
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getWebPluginClientState = (): WebPluginClientState => currentState;

export const useWebPluginClientState = (): WebPluginClientState =>
  useSyncExternalStore(subscribe, getWebPluginClientState, getWebPluginClientState);

export const commitWebPluginClientState = (patch: Partial<WebPluginClientState>): void => {
  const nextSynced = patch.synced ?? currentState.synced;
  const nextSyncError = patch.syncError !== undefined ? patch.syncError : currentState.syncError;
  const nextPlugins = patch.plugins ?? currentState.plugins;

  if (
    nextSynced === currentState.synced
    && nextSyncError === currentState.syncError
    && nextPlugins === currentState.plugins
  ) {
    return;
  }

  currentState = {
    synced: nextSynced,
    syncError: nextSyncError,
    plugins: nextPlugins,
  };
  emit();
};

export const recordWebPluginClientDiagnostic = (
  pluginId: string,
  diagnostic: PluginDiagnosticItem,
): void => {
  const existing = currentState.plugins[pluginId];
  const existingDiagnostics = existing?.diagnostics ?? [];
  const nextDiagnostics = mergePluginDiagnostics(existingDiagnostics, [diagnostic]);
  if (nextDiagnostics.length === existingDiagnostics.length) return;
  const nextStatus: WebPluginClientStatus =
    diagnostic.severity === 'error' ? 'failed' : (existing?.status ?? 'loaded');
  commitWebPluginClientState({
    plugins: {
      ...currentState.plugins,
      [pluginId]: {
        pluginId,
        sha256: existing?.sha256 ?? null,
        status: nextStatus,
        serverStatus: existing?.serverStatus ?? null,
        diagnostics: nextDiagnostics,
      },
    },
  });
};

export const resetWebPluginClientStateForTesting = (): void => {
  currentState = {
    synced: false,
    syncError: null,
    plugins: {},
  };
  emit();
};
