import { useSyncExternalStore } from 'react';

import { upstreamWebRegistry } from '../upstreams';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';

const subscribe = (listener: () => void): (() => void) => upstreamWebRegistry.subscribe(listener);
const getVersionSnapshot = (): number => upstreamWebRegistry.getSnapshotVersion();

let cachedVersion = -1;
let cachedRegistrations: readonly AnyUpstreamWebRegistration[] = [];

const getRegistrationsSnapshot = (): readonly AnyUpstreamWebRegistration[] => {
  const version = upstreamWebRegistry.getSnapshotVersion();
  if (version !== cachedVersion) {
    cachedVersion = version;
    cachedRegistrations = upstreamWebRegistry.list();
  }
  return cachedRegistrations;
};

export const useUpstreamWebRegistryVersion = (): number =>
  useSyncExternalStore(subscribe, getVersionSnapshot, getVersionSnapshot);

export const useUpstreamWebRegistrations = (): readonly AnyUpstreamWebRegistration[] =>
  useSyncExternalStore(subscribe, getRegistrationsSnapshot, getRegistrationsSnapshot);
