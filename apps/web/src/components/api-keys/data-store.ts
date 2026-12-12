import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { getClientSettings, getCodexModelsPreview, type ClientSettingsSnapshot } from '../../api/client-settings';
import { mapResult, mergeResults } from '../../api/partial-results';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';
import { previewStateFromApiResult, type CodexModelsPreviewState } from '../client-settings/codex-preview';

export interface ApiKeysSectionData {
  keys: ApiKey[] | null;
  upstreams: UpstreamOption[] | null;
  models: ControlPlaneModel[] | null;
  clientSettings: ClientSettingsSnapshot | null;
  codexPreview?: CodexModelsPreviewState | undefined;
  error: string | null;
}

export interface ApiKeyPickerState {
  pickerQuery: string;
  pickerScrollTop: number;
  pickerHasScroll: boolean;
}

const emptySectionData: ApiKeysSectionData = {
  keys: null,
  upstreams: null,
  models: null,
  clientSettings: null,
  codexPreview: undefined,
  error: null,
};

const emptyPickerState: ApiKeyPickerState = {
  pickerQuery: '',
  pickerScrollTop: 0,
  pickerHasScroll: false,
};

interface ApiKeysDataStore extends ApiKeysSectionData, ApiKeyPickerState {
  setSnapshot: (snapshot: ApiKeysSectionData) => void;
  setKeys: (keys: ApiKey[] | null) => void;
  setError: (error: string | null) => void;
  upsertKeyLocal: (key: ApiKey) => void;
  patchKeyLocal: (id: string, patch: Partial<ApiKey>) => void;
  removeKeyLocal: (id: string) => void;
  setPickerQuery: (query: string) => void;
  setPickerScrollTop: (scrollTop: number) => void;
  resetPicker: () => void;
  reset: () => void;
}

// Holds the loaded API Keys section data and breadcrumb switcher filter/scroll
// state across the list and detail subpages. Drilling into a key, switching
// between keys, or returning to the list never re-fetches and keeps the
// switcher's filter and scroll intact; leaving the API Keys section and
// entering again triggers loadApiKeysSection(), which refreshes the data and
// clears the switcher state.
export const useApiKeysDataStore = create<ApiKeysDataStore>(set => ({
  ...emptySectionData,
  ...emptyPickerState,
  setSnapshot: snapshot => set(snapshot),
  setKeys: keys => set({ keys }),
  setError: error => set({ error }),
  upsertKeyLocal: key => set(state => {
    if (state.keys === null) return state;
    const exists = state.keys.some(item => item.id === key.id);
    return {
      keys: exists
        ? state.keys.map(item => (item.id === key.id ? key : item))
        : [key, ...state.keys],
    };
  }),
  patchKeyLocal: (id, patch) => set(state => ({
    keys: state.keys?.map(item => (item.id === id ? { ...item, ...patch } : item)) ?? null,
  })),
  removeKeyLocal: id => set(state => ({
    keys: state.keys?.filter(item => item.id !== id) ?? null,
  })),
  setPickerQuery: pickerQuery => set({ pickerQuery, pickerScrollTop: 0, pickerHasScroll: false }),
  setPickerScrollTop: pickerScrollTop => set({ pickerScrollTop, pickerHasScroll: true }),
  resetPicker: () => set(emptyPickerState),
  reset: () => set({ ...emptySectionData, ...emptyPickerState }),
}));

const unloadedSectionValues: Pick<ApiKeysSectionData, 'keys' | 'upstreams' | 'models' | 'clientSettings'> = {
  keys: null,
  upstreams: null,
  models: null,
  clientSettings: null,
};

export const loadApiKeysSection = async (): Promise<ApiKeysSectionData> => {
  useApiKeysDataStore.getState().resetPicker();
  const [keysRes, upstreamsRes, modelsRes, clientSettingsRes, codexPreviewRes] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
    getClientSettings(),
    getCodexModelsPreview(),
  ]);
  const { values, error } = mergeResults(unloadedSectionValues, {
    keys: keysRes,
    upstreams: upstreamsRes,
    models: mapResult(modelsRes, body => body.data),
    clientSettings: clientSettingsRes,
  });
  const snapshot: ApiKeysSectionData = {
    ...values,
    codexPreview: previewStateFromApiResult(codexPreviewRes),
    error,
  };
  useApiKeysDataStore.getState().setSnapshot(snapshot);
  return snapshot;
};

export const reloadApiKeys = async (): Promise<{ data: ApiKey[]; error: null } | { data: null; error: string }> => {
  const result = await callApi(() => api.api.keys.$get());
  if (result.error) {
    return { data: null, error: result.error.message };
  }
  useApiKeysDataStore.setState({ keys: result.data, error: null });
  return { data: result.data, error: null };
};
