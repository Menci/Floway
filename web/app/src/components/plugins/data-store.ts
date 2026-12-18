import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { syncWebPlugins } from '../../plugins/loader';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';

export interface PluginsSectionData {
  supported: boolean | null;
  plugins: PluginRuntimeReport[] | null;
  error: string | null;
}

interface PluginPickerState {
  pickerQuery: string;
  pickerScrollTop: number;
  pickerHasScroll: boolean;
}

const sortPluginsByName = (plugins: readonly PluginRuntimeReport[]): PluginRuntimeReport[] =>
  [...plugins].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

const emptySectionData: PluginsSectionData = {
  supported: null,
  plugins: null,
  error: null,
};

const emptyPickerState: PluginPickerState = {
  pickerQuery: '',
  pickerScrollTop: 0,
  pickerHasScroll: false,
};

interface PluginsDataStore extends PluginsSectionData, PluginPickerState {
  setSnapshot: (snapshot: PluginsSectionData) => void;
  setError: (error: string | null) => void;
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
  const result = await callApi(() => api.api.plugins.$get());
  const snapshot: PluginsSectionData = result.error
    ? { supported: null, plugins: null, error: result.error.message }
    : { supported: result.data.supported, plugins: result.data.plugins, error: null };
  usePluginsDataStore.getState().setSnapshot(snapshot);
  const { supported, plugins, error } = usePluginsDataStore.getState();
  return { supported, plugins, error };
};

export const reloadPlugins = async (): Promise<
  { data: PluginRuntimeReport[]; supported: boolean; error: null }
  | { data: null; supported: null; error: string }
> => {
  const result = await callApi(() => api.api.plugins.$get());
  if (result.error) {
    return { data: null, supported: null, error: result.error.message };
  }
  usePluginsDataStore.getState().setSnapshot({
    supported: result.data.supported,
    plugins: result.data.plugins,
    error: null,
  });
  return {
    data: usePluginsDataStore.getState().plugins!,
    supported: result.data.supported,
    error: null,
  };
};
