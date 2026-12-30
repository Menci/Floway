import { createElement, lazy, useCallback, useMemo, useSyncExternalStore } from 'react';

import { authFetch } from '../api/auth-fetch';
import {
  createDegradedUpstreamWebRegistration,
  wrapPluginUpstreamRegistration,
} from '../components/plugins/degraded-upstream';
import { i18n } from '../i18n';
import type { TFunction } from '../i18n/translation';
import {
  getWebPluginClientState,
  useWebPluginClientState,
  type WebPluginClientState,
} from '../plugins/client-state';
import {
  ensureAllContributionsLoaded,
  ensureContributionsResolved,
  registerWebPluginContributionDriver,
} from '../plugins/loader';
import { createUpstreamContributionDriver } from '../plugins/upstream-driver';
import { useUserPreferences } from '../stores/use-preferences';
import { azureWebMeta } from '@floway-dev/upstream-azure-web/meta';
import { chatgptWebMeta } from '@floway-dev/upstream-chatgpt-web/meta';
import { claudeCodeWebMeta } from '@floway-dev/upstream-claude-code-web/meta';
import { copilotWebMeta } from '@floway-dev/upstream-copilot-web/meta';
import { customWebMeta } from '@floway-dev/upstream-custom-web/meta';
import { kimiCodeWebMeta } from '@floway-dev/upstream-kimi-code-web/meta';
import { ollamaWebMeta } from '@floway-dev/upstream-ollama-web/meta';
import {
  isNamespacedUpstreamKind,
  type UpstreamKind,
} from '@floway-dev/upstream-shared';
import { vertexWebMeta } from '@floway-dev/upstream-vertex-web/meta';
import {
  initUpstreamWebRuntime,
  registerUpstreamWebRegistrations,
  upstreamVendorLocaleNamespace,
  upstreamWebRegistry,
  type AnyUpstreamWebRegistration,
  type UpstreamTranslator,
} from '@floway-dev/upstream-web';

type ConfigSectionComponent = AnyUpstreamWebRegistration['ConfigSection'];
type ApiPathsSectionComponent = NonNullable<AnyUpstreamWebRegistration['ApiPathsSection']>;

interface LoadedBuiltinEditorSections {
  readonly ConfigSection: ConfigSectionComponent;
  readonly ApiPathsSection?: ApiPathsSectionComponent;
}

interface PreloadableBuiltinEditor {
  readonly sections: {
    readonly ConfigSection: ConfigSectionComponent;
    readonly ApiPathsSection?: ApiPathsSectionComponent;
  };
  readonly preload: () => Promise<void>;
}

// Route loaders preload the active vendor's editor chunk before rendering so
// navigation never flashes a Suspense spinner. Rendering through `loaded` once
// resolved avoids `React.lazy`'s first-render uninitialized suspension even
// when the underlying dynamic import is already settled.
const createPreloadableBuiltinEditor = (
  loadModule: () => Promise<LoadedBuiltinEditorSections>,
  options?: { readonly hasApiPaths?: boolean },
): PreloadableBuiltinEditor => {
  let loaded: LoadedBuiltinEditorSections | null = null;
  let pending: Promise<LoadedBuiltinEditorSections> | null = null;

  const ensureLoaded = (): Promise<LoadedBuiltinEditorSections> => {
    pending ??= loadModule().then(
      sections => {
        loaded = sections;
        return sections;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    );
    return pending;
  };

  const LazyConfigSection = lazy(() => ensureLoaded().then(sections => ({ default: sections.ConfigSection })));
  const ConfigSection: ConfigSectionComponent = props => {
    const Resolved = loaded?.ConfigSection ?? null;
    return Resolved !== null ? createElement(Resolved, props) : createElement(LazyConfigSection, props);
  };

  let ApiPathsSection: ApiPathsSectionComponent | undefined;
  if (options?.hasApiPaths === true) {
    const LazyApiPathsSection = lazy(() => ensureLoaded().then(sections => {
      if (sections.ApiPathsSection === undefined) {
        throw new Error('Built-in upstream editor module did not export ApiPathsSection.');
      }
      return { default: sections.ApiPathsSection };
    }));
    ApiPathsSection = props => {
      const Resolved = loaded?.ApiPathsSection ?? null;
      return Resolved !== null ? createElement(Resolved, props) : createElement(LazyApiPathsSection, props);
    };
  }

  return {
    sections: {
      ConfigSection,
      ...(ApiPathsSection !== undefined ? { ApiPathsSection } : {}),
    },
    preload: async () => {
      await ensureLoaded();
    },
  };
};

const customEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-custom-web/config-section').then(module => ({
    ConfigSection: module.CustomConfig as ConfigSectionComponent,
    ApiPathsSection: module.CustomApiPaths,
  })),
  { hasApiPaths: true },
);
const azureEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-azure-web/config-section').then(module => ({
    ConfigSection: module.AzureConfig as ConfigSectionComponent,
  })),
);
const vertexEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-vertex-web/config-section').then(module => ({
    ConfigSection: module.VertexConfig as ConfigSectionComponent,
  })),
);
const copilotEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-copilot-web/config-section').then(module => ({
    ConfigSection: module.CopilotConfig as ConfigSectionComponent,
  })),
);
const chatgptEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-chatgpt-web/config-section').then(module => ({
    ConfigSection: module.ChatGPTConfig as ConfigSectionComponent,
  })),
);
const claudeCodeEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-claude-code-web/config-section').then(module => ({
    ConfigSection: module.ClaudeCodeConfig as ConfigSectionComponent,
  })),
);
const kimiCodeEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-kimi-code-web/config-section').then(module => ({
    ConfigSection: module.KimiCodeConfig as ConfigSectionComponent,
  })),
);
const ollamaEditor = createPreloadableBuiltinEditor(
  () => import('@floway-dev/upstream-ollama-web/config-section').then(module => ({
    ConfigSection: module.OllamaConfig as ConfigSectionComponent,
  })),
);

const BUILTIN_EDITOR_PRELOADERS: Readonly<Record<string, () => Promise<void>>> = {
  [customWebMeta.kind]: customEditor.preload,
  [azureWebMeta.kind]: azureEditor.preload,
  [vertexWebMeta.kind]: vertexEditor.preload,
  [copilotWebMeta.kind]: copilotEditor.preload,
  [chatgptWebMeta.kind]: chatgptEditor.preload,
  [claudeCodeWebMeta.kind]: claudeCodeEditor.preload,
  [kimiCodeWebMeta.kind]: kimiCodeEditor.preload,
  [ollamaWebMeta.kind]: ollamaEditor.preload,
};

// Single frontend registration manifest for all built-in upstreams. Order here
// governs the New Upstream picker order across the dashboard.
const BUILTIN_UPSTREAM_WEB_REGISTRATIONS: readonly AnyUpstreamWebRegistration[] = [
  { ...customWebMeta, ...customEditor.sections },
  { ...azureWebMeta, ...azureEditor.sections },
  { ...vertexWebMeta, ...vertexEditor.sections },
  { ...copilotWebMeta, ...copilotEditor.sections },
  { ...chatgptWebMeta, ...chatgptEditor.sections },
  { ...claudeCodeWebMeta, ...claudeCodeEditor.sections },
  { ...kimiCodeWebMeta, ...kimiCodeEditor.sections },
  { ...ollamaWebMeta, ...ollamaEditor.sections },
];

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

const localizedUpstreamKindField = (
  kind: UpstreamKind,
  field: 'label' | 'description',
  t: TFunction,
  defaultValue: string,
): string => {
  if (isNamespacedUpstreamKind(kind)) {
    return i18n.t(`kind.${field}`, {
      ns: upstreamVendorLocaleNamespace(kind),
      defaultValue,
    });
  }
  return t(`upstreamVendors.${kind}.kind.${field}`, defaultValue);
};

export const localizedUpstreamKindLabel = (
  kind: UpstreamKind,
  t: TFunction,
  registration?: AnyUpstreamWebRegistration,
): string => localizedUpstreamKindField(kind, 'label', t, registration?.displayName ?? kind);

export const localizedUpstreamKindDescription = (
  kind: UpstreamKind,
  t: TFunction,
): string => localizedUpstreamKindField(kind, 'description', t, '');

export const translateUpstreamKey = (
  kind: UpstreamKind,
  key: string,
  options?: {
    readonly t?: TFunction | undefined;
    readonly values?: Readonly<Record<string, unknown>> | undefined;
  },
): string => {
  const values = options?.values;
  if (isNamespacedUpstreamKind(kind)) {
    const nsOptions = { ...values, ns: upstreamVendorLocaleNamespace(kind) };
    if (i18n.exists(key, nsOptions)) {
      return i18n.t(key, nsOptions);
    }
  }
  const translate = options?.t;
  if (translate !== undefined) {
    return values !== undefined ? translate(key, values) : translate(key);
  }
  return values !== undefined ? i18n.t(key, values) : i18n.t(key);
};

export const createUpstreamTranslator = (
  kind: UpstreamKind,
  t?: TFunction,
): UpstreamTranslator =>
  (key, values) => translateUpstreamKey(kind, key, { t, values });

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

export const ensureAllUpstreamPluginsLoaded = (): Promise<void> =>
  ensureAllContributionsLoaded('upstreams');

export const preloadUpstreamKindEditor = async (
  kind: string,
  signal?: AbortSignal,
): Promise<void> => {
  await Promise.all([
    BUILTIN_EDITOR_PRELOADERS[kind]?.(),
    upstreamWebRegistry.find(kind)?.preloadEditor?.({ signal }),
  ]);
};

export const ensureUpstreamKindCreatable = async (kind: string): Promise<boolean> => {
  await ensureContributionsResolved('upstreams', [kind], {
    isSatisfied: isUpstreamKindCreatable,
    registerUnknownFallback: false,
  });
  return isUpstreamKindCreatable(kind);
};

export { upstreamWebRegistry };
