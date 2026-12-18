import { useSyncExternalStore } from 'react';

import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';

export type WebPluginClientStatus = 'loaded' | 'incompatible' | 'failed';

export interface WebPluginClientEntryState {
  readonly pluginId: string;
  readonly sha256: string;
  readonly status: WebPluginClientStatus;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export interface WebPluginClientState {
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

export const subscribeWebPluginClientState = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getWebPluginClientState = (): WebPluginClientState => currentState;

export const useWebPluginClientState = (): WebPluginClientState =>
  useSyncExternalStore(subscribeWebPluginClientState, getWebPluginClientState, getWebPluginClientState);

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

export const recordPluginClientDiagnostic = (
  pluginId: string,
  diagnostic: PluginDiagnosticItem,
): void => {
  const existing = currentState.plugins[pluginId];
  const existingDiagnostics = existing?.diagnostics ?? [];
  if (existingDiagnostics.some(item => isSameDiagnostic(item, diagnostic))) return;
  const nextDiagnostics = [...existingDiagnostics, diagnostic];
  const nextStatus: WebPluginClientStatus =
    diagnostic.severity === 'error' ? 'failed' : (existing?.status ?? 'loaded');
  setWebPluginClientEntry({
    pluginId,
    sha256: existing?.sha256 ?? '',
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
