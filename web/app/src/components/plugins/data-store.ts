import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { syncWebPlugins } from '../../plugins/loader';
import type { PluginRuntimeReport, PluginSdkMeta } from '@floway-dev/gateway-plugins-shared';

export interface PluginsSectionData {
  plugins: PluginRuntimeReport[] | null;
  sdkMeta: PluginSdkMeta | null;
  error: string | null;
  sdkError: string | null;
}

interface PluginPickerState {
  pickerQuery: string;
  pickerScrollTop: number;
  pickerHasScroll: boolean;
}

const sortPluginsByName = (plugins: readonly PluginRuntimeReport[]): PluginRuntimeReport[] =>
  [...plugins].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

const emptySectionData: PluginsSectionData = {
  plugins: null,
  sdkMeta: null,
  error: null,
  sdkError: null,
};

const emptyPickerState: PluginPickerState = {
  pickerQuery: '',
  pickerScrollTop: 0,
  pickerHasScroll: false,
};

interface PluginsDataStore extends PluginsSectionData, PluginPickerState {
  setSnapshot: (snapshot: PluginsSectionData) => void;
  setError: (error: string | null) => void;
  setSdkError: (sdkError: string | null) => void;
  upsertPluginLocal: (plugin: PluginRuntimeReport) => void;
  patchPluginLocal: (id: string, patch: Partial<PluginRuntimeReport>) => void;
  removePluginLocal: (id: string) => void;
  setPickerQuery: (query: string) => void;
  setPickerScrollTop: (scrollTop: number) => void;
  resetPicker: () => void;
  resetForTesting: () => void;
}

// Holds loaded plugin reports (kept sorted by name) and breadcrumb switcher
// filter/scroll state across the list and detail subpages so drilling into a
// plugin or switching between plugins avoids redundant refetches.
export const usePluginsDataStore = create<PluginsDataStore>(set => ({
  ...emptySectionData,
  ...emptyPickerState,
  setSnapshot: snapshot => set({
    ...snapshot,
    plugins: snapshot.plugins ? sortPluginsByName(snapshot.plugins) : null,
  }),
  setError: error => set({ error }),
  setSdkError: sdkError => set({ sdkError }),
  upsertPluginLocal: plugin => set(state => {
    if (state.plugins === null) return state;
    const exists = state.plugins.some(item => item.id === plugin.id);
    const next = exists
      ? state.plugins.map(item => (item.id === plugin.id ? plugin : item))
      : [...state.plugins, plugin];
    return { plugins: sortPluginsByName(next) };
  }),
  patchPluginLocal: (id, patch) => set(state => ({
    plugins: state.plugins === null
      ? null
      : sortPluginsByName(state.plugins.map(item => (item.id === id ? { ...item, ...patch } : item))),
  })),
  removePluginLocal: id => set(state => ({
    plugins: state.plugins?.filter(item => item.id !== id) ?? null,
  })),
  setPickerQuery: pickerQuery => set({ pickerQuery, pickerScrollTop: 0, pickerHasScroll: false }),
  setPickerScrollTop: pickerScrollTop => set({ pickerScrollTop, pickerHasScroll: true }),
  resetPicker: () => set(emptyPickerState),
  resetForTesting: () => set({ ...emptySectionData, ...emptyPickerState }),
}));

export const loadPluginsSection = async (): Promise<PluginsSectionData> => {
  usePluginsDataStore.getState().resetPicker();
  // Reconcile the browser runtime with server state whenever an operator enters
  // the Plugins section so out-of-band CLI or multi-tab changes are reflected.
  void syncWebPlugins();
  const [pluginsResult, sdkResult] = await Promise.all([
    callApi(() => api.api.plugins.$get()),
    callApi(() => api.api.plugins.sdk['meta.json'].$get()),
  ]);
  const sdkMeta = sdkResult.error ? null : sdkResult.data;
  const sdkError = sdkResult.error !== undefined && sdkResult.error.status !== 404
    ? sdkResult.error.message
    : null;
  const snapshot: PluginsSectionData = pluginsResult.error
    ? { plugins: null, sdkMeta, error: pluginsResult.error.message, sdkError }
    : { plugins: pluginsResult.data.plugins, sdkMeta, error: null, sdkError };
  usePluginsDataStore.getState().setSnapshot(snapshot);
  const { plugins, sdkMeta: storedSdkMeta, error, sdkError: storedSdkError } = usePluginsDataStore.getState();
  return { plugins, sdkMeta: storedSdkMeta, error, sdkError: storedSdkError };
};

export const reloadPlugins = async (): Promise<
  { data: PluginRuntimeReport[]; error: null }
  | { data: null; error: string }
> => {
  const result = await callApi(() => api.api.plugins.$get());
  if (result.error) {
    return { data: null, error: result.error.message };
  }
  const { sdkMeta, sdkError } = usePluginsDataStore.getState();
  usePluginsDataStore.getState().setSnapshot({
    plugins: result.data.plugins,
    sdkMeta,
    error: null,
    sdkError,
  });
  return {
    data: usePluginsDataStore.getState().plugins!,
    error: null,
  };
};
