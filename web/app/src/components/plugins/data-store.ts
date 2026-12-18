import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { sortPluginsByName } from './status';
import {
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginRuntimeReport,
  type PluginSdkMeta,
} from '@floway-dev/gateway-plugins-shared';

export interface PluginsSectionData {
  plugins: PluginRuntimeReport[] | null;
  sdkMeta: PluginSdkMeta | null;
  error: string | null;
}

export interface PluginPickerState {
  pickerQuery: string;
  pickerScrollTop: number;
  pickerHasScroll: boolean;
}

const emptySectionData: PluginsSectionData = {
  plugins: null,
  sdkMeta: null,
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
  reset: () => void;
}

// Holds loaded plugin reports and breadcrumb switcher filter/scroll state
// across the list and detail subpages so drilling into a plugin or switching
// between plugins avoids redundant refetches.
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
  reset: () => set({ ...emptySectionData, ...emptyPickerState }),
}));

export const loadPluginsSection = async (): Promise<PluginsSectionData> => {
  usePluginsDataStore.getState().resetPicker();
  const [pluginsResult, sdkResult] = await Promise.all([
    callApi(() => api.api.plugins.$get()),
    callApi(() => api.api.plugins.sdk['meta.json'].$get()),
  ]);
  const sdkMeta = sdkResult.error ? null : sdkResult.data;
  const sdkError = sdkResult.error !== undefined && sdkResult.error.status !== 404
    ? sdkResult.error.message
    : null;
  const snapshot: PluginsSectionData = pluginsResult.error
    ? { plugins: null, sdkMeta, error: pluginsResult.error.message }
    : { plugins: sortPluginsByName(pluginsResult.data.plugins), sdkMeta, error: sdkError };
  usePluginsDataStore.getState().setSnapshot(snapshot);
  return snapshot;
};

export const reloadPlugins = async (): Promise<
  { data: PluginRuntimeReport[]; error: null }
  | { data: null; error: string }
> => {
  const result = await callApi(() => api.api.plugins.$get());
  if (result.error) {
    return { data: null, error: result.error.message };
  }
  const plugins = sortPluginsByName(result.data.plugins);
  usePluginsDataStore.setState({ plugins, error: null });
  return { data: plugins, error: null };
};

const filenameFromContentDisposition = (header: string | null, fallback: string): string => {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/.exec(header);
  return match?.[1] ?? fallback;
};

export const downloadPluginArchive = async (plugin: PluginRuntimeReport): Promise<string | null> => {
  const response = await api.api.plugins[':id'].archive.$get({ param: { id: plugin.id } });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const parsed = (await response.json()) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.length > 0) message = parsed.error;
    } catch {
      // Non-JSON error body; keep status summary.
    }
    return message;
  }

  const blob = await response.blob();
  const fallback = `${plugin.id}-${plugin.version}${PLUGIN_ARCHIVE_EXTENSION}`;
  const filename = filenameFromContentDisposition(response.headers.get('content-disposition'), fallback);
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
  return null;
};
