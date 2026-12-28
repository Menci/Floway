import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { getClientSettings, type ClientSettingsSnapshot } from '../../api/client-settings';
import { mapResult, mergeResults } from '../../api/partial-results';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';
import { ensureUpstreamKindsResolved } from '../../upstreams';
import { sortApiKeysByName } from '@floway-dev/gateway-contracts';

export interface ApiKeysSectionData {
  keys: ApiKey[] | null;
  upstreams: UpstreamOption[] | null;
  models: ControlPlaneModel[] | null;
  clientSettings: ClientSettingsSnapshot | null;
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
  setSnapshot: snapshot => set({
    ...snapshot,
    keys: snapshot.keys ? sortApiKeysByName(snapshot.keys) : null,
  }),
  setKeys: keys => set({ keys: keys ? sortApiKeysByName(keys) : null }),
  setError: error => set({ error }),
  upsertKeyLocal: key => set(state => {
    if (state.keys === null) return state;
    const exists = state.keys.some(item => item.id === key.id);
    const next = exists
      ? state.keys.map(item => (item.id === key.id ? key : item))
      : [...state.keys, key];
    return { keys: sortApiKeysByName(next) };
  }),
  patchKeyLocal: (id, patch) => set(state => ({
    keys: state.keys === null
      ? null
      : sortApiKeysByName(state.keys.map(item => (item.id === id ? { ...item, ...patch } : item))),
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
  const [keysRes, upstreamsRes, modelsRes, clientSettingsRes] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
    getClientSettings(),
  ]);
  const { values, error } = mergeResults(unloadedSectionValues, {
    keys: keysRes,
    upstreams: upstreamsRes,
    models: mapResult(modelsRes, body => body.data),
    clientSettings: clientSettingsRes,
  });
  const kinds = [
    ...(values.upstreams ?? []).map(upstream => upstream.kind),
    ...(values.models ?? []).flatMap(model => model.upstreams.map(upstream => upstream.kind)),
  ];
  await ensureUpstreamKindsResolved(kinds);
  const snapshot: ApiKeysSectionData = {
    ...values,
    keys: values.keys ? sortApiKeysByName(values.keys) : null,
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
  const keys = sortApiKeysByName(result.data);
  useApiKeysDataStore.setState({ keys, error: null });
  return { data: keys, error: null };
};
