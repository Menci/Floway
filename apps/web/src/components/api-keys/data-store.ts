import { create } from 'zustand';

import { api, callApi } from '../../api/client';
import { mapResult, mergeResults } from '../../api/partial-results';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../../api/types';

export interface ApiKeysSectionData {
  keys: ApiKey[] | null;
  upstreams: UpstreamOption[] | null;
  models: ControlPlaneModel[] | null;
  error: string | null;
}

const emptySectionData: ApiKeysSectionData = {
  keys: null,
  upstreams: null,
  models: null,
  error: null,
};

interface ApiKeysDataStore extends ApiKeysSectionData {
  setSnapshot: (snapshot: ApiKeysSectionData) => void;
  setKeys: (keys: ApiKey[] | null) => void;
  setError: (error: string | null) => void;
  upsertKeyLocal: (key: ApiKey) => void;
  patchKeyLocal: (id: string, patch: Partial<ApiKey>) => void;
  removeKeyLocal: (id: string) => void;
  reset: () => void;
}

// Holds the loaded API Keys section data across the list and detail subpages so
// drilling into a key or returning to the list never re-fetches, while any
// write refreshes the full key list in place so returning always shows the
// latest state immediately.
export const useApiKeysDataStore = create<ApiKeysDataStore>(set => ({
  ...emptySectionData,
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
  reset: () => set(emptySectionData),
}));

const unloadedSectionValues: Pick<ApiKeysSectionData, 'keys' | 'upstreams' | 'models'> = {
  keys: null,
  upstreams: null,
  models: null,
};

export const loadApiKeysSection = async (): Promise<ApiKeysSectionData> => {
  const [keysRes, upstreamsRes, modelsRes] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
  ]);
  const { values, error } = mergeResults(unloadedSectionValues, {
    keys: keysRes,
    upstreams: upstreamsRes,
    models: mapResult(modelsRes, body => body.data),
  });
  const snapshot: ApiKeysSectionData = { ...values, error };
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
