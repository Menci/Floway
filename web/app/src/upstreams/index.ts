import { useCallback, useSyncExternalStore } from 'react';

import { authFetch } from '../api/auth-fetch';
import { createDegradedUpstreamWebRegistration } from '../components/plugins/degraded-upstream';
import { setDegradedUpstreamWebFactory } from '../plugins/upstream-driver';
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
setDegradedUpstreamWebFactory(createDegradedUpstreamWebRegistration);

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

export const useUpstreamWebRegistrations = (): readonly AnyUpstreamWebRegistration[] =>
  useSyncExternalStore(subscribeRegistry, getRegistrationsSnapshot, getRegistrationsSnapshot);

export { upstreamWebRegistry };
