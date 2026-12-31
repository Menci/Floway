import { useSyncExternalStore } from 'react';

import type { PluginLocalizedText } from '@floway-dev/plugin-contracts';
import type { CustomControlPlaneRoutes } from '@floway-dev/upstream-custom-control-plane';
import { createUpstreamApiClient } from '@floway-dev/upstream-web';
import { abortOptions, callApi, isAbortError } from '@floway-dev/web-lib';

export interface CustomMetadataProviderOption {
  readonly id: string;
  readonly name: PluginLocalizedText;
}

export type CustomMetadataProvidersStoreState =
  | { readonly status: 'idle'; readonly providers: readonly CustomMetadataProviderOption[]; readonly error: null }
  | { readonly status: 'loaded'; readonly providers: readonly CustomMetadataProviderOption[]; readonly error: null }
  | { readonly status: 'error'; readonly providers: readonly CustomMetadataProviderOption[]; readonly error: string };

const IDLE_STATE: CustomMetadataProvidersStoreState = {
  status: 'idle',
  providers: [],
  error: null,
};

const customApi = createUpstreamApiClient<CustomControlPlaneRoutes>('custom');

let state: CustomMetadataProvidersStoreState = IDLE_STATE;
let latestRequestSeq = 0;
const listeners = new Set<() => void>();

const setState = (next: CustomMetadataProvidersStoreState): void => {
  state = next;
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

const getSnapshot = (): CustomMetadataProvidersStoreState => state;

export const preloadCustomMetadataProviders = async (signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return;
  const seq = ++latestRequestSeq;
  const result = await callApi(() =>
    customApi['metadata-providers'].$get(undefined, abortOptions(signal)));
  if (signal?.aborted || seq !== latestRequestSeq) return;
  if (result.error) {
    if (isAbortError(result.error.cause)) return;
    setState({ status: 'error', providers: [], error: result.error.message });
    return;
  }
  setState({ status: 'loaded', providers: result.data.providers, error: null });
};

export const useCustomMetadataProvidersStore = (): CustomMetadataProvidersStoreState =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

export const resetCustomMetadataProvidersStoreForTesting = (): void => {
  latestRequestSeq += 1;
  state = IDLE_STATE;
};
