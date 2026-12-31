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

const emptySectionData: ApiKeysSectionData = {
  keys: null,
  upstreams: null,
  models: null,
  clientSettings: null,
  error: null,
};

const emptyPickerState = {
  pickerQuery: '',
  pickerScrollTop: 0,
  pickerHasScroll: false,
};

interface ApiKeysDataStore extends ApiKeysSectionData {
  pickerQuery: string;
  pickerScrollTop: number;
  pickerHasScroll: boolean;
  setSnapshot: (snapshot: ApiKeysSectionData) => void;
  setError: (error: string | null) => void;
  upsertKeyLocal: (key: ApiKey) => void;
  patchKeyLocal: (id: string, patch: Partial<ApiKey>) => void;
  removeKeyLocal: (id: string) => void;
  setPickerQuery: (query: string) => void;
  setPickerScrollTop: (scrollTop: number) => void;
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
  reset: () => set({ ...emptySectionData, ...emptyPickerState }),
}));

export const loadApiKeysSection = async (): Promise<ApiKeysSectionData> => {
  useApiKeysDataStore.setState(emptyPickerState);
  const [keysRes, upstreamsRes, modelsRes, clientSettingsRes] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
    getClientSettings(),
  ]);
  const { values, error } = mergeResults<Omit<ApiKeysSectionData, 'error'>>({
    keys: null,
    upstreams: null,
    models: null,
    clientSettings: null,
  }, {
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

export const syncApiKeysAfterMutation = async (
  fallback: (store: ApiKeysDataStore) => void,
): Promise<{ keys: ApiKey[] | null; error: string | null }> => {
  const result = await callApi(() => api.api.keys.$get());
  if (result.error) {
    fallback(useApiKeysDataStore.getState());
    return { keys: null, error: result.error.message };
  }
  const keys = sortApiKeysByName(result.data);
  useApiKeysDataStore.setState({ keys, error: null });
  return { keys, error: null };
};

export const deleteApiKeyAndSync = async (
  key: Pick<ApiKey, 'id' | 'name'>,
  toasts: {
    start: (message: string) => { settle: () => void; succeed: (message: string) => void };
  },
  messages: { pending: string; success: string },
): Promise<{ ok: true; refreshError: string | null } | { ok: false; error: string }> => {
  const handle = toasts.start(messages.pending);
  const result = await callApi(() => api.api.keys[':id'].$delete({ param: { id: key.id } }));
  if (result.error) {
    handle.settle();
    return { ok: false, error: result.error.message };
  }
  const refreshed = await syncApiKeysAfterMutation(store => store.removeKeyLocal(key.id));
  if (refreshed.error !== null) useApiKeysDataStore.getState().setError(refreshed.error);
  handle.succeed(messages.success);
  return { ok: true, refreshError: refreshed.error };
};
