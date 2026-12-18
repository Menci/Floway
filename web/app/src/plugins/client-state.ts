import { useSyncExternalStore } from 'react';

import type {
  PluginDiagnosticItem,
  PluginServerStatus,
} from '@floway-dev/gateway-plugins-shared';

export type WebPluginClientStatus = 'loaded' | 'incompatible' | 'failed';

export interface WebPluginClientEntryState {
  readonly pluginId: string;
  readonly sha256: string;
  readonly status: WebPluginClientStatus;
  readonly serverStatus: PluginServerStatus;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface WebPluginClientState {
  readonly synced: boolean;
  readonly syncError: string | null;
  readonly plugins: Readonly<Record<string, WebPluginClientEntryState>>;
}

export interface WebPluginClientStatePatch {
  readonly synced?: boolean;
  readonly syncError?: string | null;
  readonly plugins?: Readonly<Record<string, WebPluginClientEntryState>>;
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

export const commitWebPluginClientState = (patch: WebPluginClientStatePatch): void => {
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

export const removeWebPluginClientEntry = (pluginId: string): void => {
  if (!Object.hasOwn(currentState.plugins, pluginId)) return;
  const next = { ...currentState.plugins };
  delete next[pluginId];
  currentState = {
    ...currentState,
    plugins: next,
  };
  emit();
};

const isSameDiagnostic = (left: PluginDiagnosticItem, right: PluginDiagnosticItem): boolean =>
  left.side === right.side
  && left.severity === right.severity
  && left.code === right.code
  && left.message === right.message
  && left.packageName === right.packageName
  && left.symbolName === right.symbolName
  && left.detail === right.detail;

export const areDiagnosticsEqual = (
  left: readonly PluginDiagnosticItem[],
  right: readonly PluginDiagnosticItem[],
): boolean =>
  left.length === right.length && left.every((item, index) => isSameDiagnostic(item, right[index]!));

export const mergePluginDiagnostics = (
  base: readonly PluginDiagnosticItem[],
  additions: readonly PluginDiagnosticItem[],
): readonly PluginDiagnosticItem[] => {
  if (additions.length === 0) return base;
  const merged = [...base];
  for (const item of additions) {
    if (!merged.some(existing => isSameDiagnostic(existing, item))) {
      merged.push(item);
    }
  }
  return merged;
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
        sha256: existing?.sha256 ?? '',
        status: nextStatus,
        serverStatus: existing?.serverStatus ?? 'not-provided',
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
