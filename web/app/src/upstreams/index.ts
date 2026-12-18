import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { authFetch } from '../api/auth-fetch';
import {
  createDegradedUpstreamWebRegistration,
  wrapPluginUpstreamRegistration,
} from '../components/plugins/degraded-upstream';
import type { TFunction } from '../i18n/translation';
import {
  getWebPluginClientState,
  useWebPluginClientState,
  type WebPluginClientState,
} from '../plugins/client-state';
import {
  ensureContributionsResolved,
  registerWebPluginContributionDriver,
  syncWebPlugins,
} from '../plugins/loader';
import { createUpstreamContributionDriver } from '../plugins/upstream-driver';
import { useUserPreferences } from '../stores/use-preferences';
import { azureWebRegistration } from '@floway-dev/upstream-azure-web';
import { chatgptWebRegistration } from '@floway-dev/upstream-chatgpt-web';
import { claudeCodeWebRegistration } from '@floway-dev/upstream-claude-code-web';
import { copilotWebRegistration } from '@floway-dev/upstream-copilot-web';
import { customWebRegistration } from '@floway-dev/upstream-custom-web';
import { kimiCodeWebRegistration } from '@floway-dev/upstream-kimi-code-web';
import { ollamaWebRegistration } from '@floway-dev/upstream-ollama-web';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { vertexWebRegistration } from '@floway-dev/upstream-vertex-web';
import {
  initUpstreamWebRuntime,
  registerUpstreamWebRegistrations,
  upstreamWebRegistry,
  type AnyUpstreamWebRegistration,
} from '@floway-dev/upstream-web';

// Single frontend registration manifest for all built-in upstreams. Order here
// governs the New Upstream picker order across the dashboard.
const BUILTIN_UPSTREAM_WEB_REGISTRATIONS = [
  customWebRegistration,
  azureWebRegistration,
  vertexWebRegistration,
  copilotWebRegistration,
  chatgptWebRegistration,
  claudeCodeWebRegistration,
  kimiCodeWebRegistration,
  ollamaWebRegistration,
] as const;

initUpstreamWebRuntime({
  fetch: authFetch,
  useQuotaDisplay: () => useUserPreferences().quotaDisplay,
});

registerUpstreamWebRegistrations(BUILTIN_UPSTREAM_WEB_REGISTRATIONS);
const upstreamContributionDriver = createUpstreamContributionDriver({
  createDegradedRegistration: createDegradedUpstreamWebRegistration,
  wrapRegistration: wrapPluginUpstreamRegistration,
});
registerWebPluginContributionDriver(upstreamContributionDriver);

export { upstreamContributionDriver as upstreamContributionDriverForTesting };

const isPluginKindServerAvailable = (
  kind: string,
  state: WebPluginClientState = getWebPluginClientState(),
): boolean => {
  const pluginOwner = upstreamWebRegistry.getPluginOwner(kind);
  if (pluginOwner !== null) {
    const serverStatus = state.plugins[pluginOwner]?.serverStatus ?? null;
    if (serverStatus === null) return upstreamWebRegistry.isBuiltin(kind);
    if (serverStatus === 'active' || serverStatus === 'standby') return true;
    return upstreamWebRegistry.isBuiltin(kind) && serverStatus === 'not-provided';
  }
  return upstreamWebRegistry.isBuiltin(kind);
};

const subscribeRegistry = (listener: () => void): (() => void) => upstreamWebRegistry.subscribe(listener);

let cachedVersion = -1;
let cachedRegistrations: readonly AnyUpstreamWebRegistration[] = [];

const getRegistrationsSnapshot = (): readonly AnyUpstreamWebRegistration[] => {
  const version = upstreamWebRegistry.getVersion();
  if (version !== cachedVersion) {
    cachedVersion = version;
    cachedRegistrations = upstreamWebRegistry.list();
  }
  return cachedRegistrations;
};

export const useUpstreamWebRegistration = (
  kind: UpstreamKind | null,
): AnyUpstreamWebRegistration | undefined => {
  const getSnapshot = useCallback(
    () => (kind === null ? undefined : upstreamWebRegistry.find(kind)),
    [kind],
  );
  return useSyncExternalStore(subscribeRegistry, getSnapshot, getSnapshot);
};

export const useRequiredUpstreamWebRegistration = (
  kind: UpstreamKind,
): AnyUpstreamWebRegistration => {
  const getSnapshot = useCallback(
    () => upstreamWebRegistry.get(kind),
    [kind],
  );
  return useSyncExternalStore(subscribeRegistry, getSnapshot, getSnapshot);
};

export const localizedUpstreamKindLabel = (
  kind: UpstreamKind,
  t: TFunction,
  registration?: AnyUpstreamWebRegistration,
): string => t(`upstreamVendors.${kind}.kind.label`, registration?.displayName ?? kind);

export const useUpstreamWebRegistrations = (): readonly AnyUpstreamWebRegistration[] =>
  useSyncExternalStore(subscribeRegistry, getRegistrationsSnapshot, getRegistrationsSnapshot);

const isUpstreamKindCreatable = (kind: string): boolean =>
  upstreamWebRegistry.has(kind)
  && !upstreamWebRegistry.isDegraded(kind)
  && isPluginKindServerAvailable(kind);

export const useCreatableUpstreamRegistrations = (): readonly AnyUpstreamWebRegistration[] => {
  const registrations = useUpstreamWebRegistrations();
  const pluginClientState = useWebPluginClientState();
  return useMemo(
    () => registrations.filter(registration =>
      !upstreamWebRegistry.isDegraded(registration.kind)
      && isPluginKindServerAvailable(registration.kind, pluginClientState)),
    [pluginClientState, registrations],
  );
};

export const ensureUpstreamKindsResolved = (kinds: readonly string[]): Promise<void> =>
  ensureContributionsResolved('upstreams', kinds);

export const ensureUpstreamKindCreatable = async (kind: string): Promise<boolean> => {
  if (!isUpstreamKindCreatable(kind)) {
    await syncWebPlugins();
  }
  return isUpstreamKindCreatable(kind);
};

export { upstreamWebRegistry };
