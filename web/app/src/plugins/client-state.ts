import { useSyncExternalStore } from 'react';

import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';

export type WebPluginClientStatus = 'loaded' | 'incompatible' | 'failed';

interface WebPluginClientEntryState {
  readonly pluginId: string;
  readonly status: WebPluginClientStatus;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

interface WebPluginClientState {
  readonly synced: boolean;
  readonly plugins: Readonly<Record<string, WebPluginClientEntryState>>;
}

const listeners = new Set<() => void>();

let currentState: WebPluginClientState = {
  synced: false,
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

export const markWebPluginsSynced = (): void => {
  if (currentState.synced) return;
  currentState = {
    ...currentState,
    synced: true,
  };
  emit();
};

export const setWebPluginClientEntry = (entry: WebPluginClientEntryState): void => {
  currentState = {
    ...currentState,
    plugins: {
      ...currentState.plugins,
      [entry.pluginId]: entry,
    },
  };
  emit();
};

export const removeWebPluginClientEntry = (pluginId: string): void => {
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
  setWebPluginClientEntry({
    pluginId,
    status: nextStatus,
    diagnostics: nextDiagnostics,
  });
};

export const resetWebPluginClientStateForTesting = (): void => {
  currentState = {
    synced: false,
    plugins: {},
  };
  emit();
};
