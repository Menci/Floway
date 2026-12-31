import { useCallback, useSyncExternalStore, type ComponentType } from 'react';

import { flowaySessionHeader, getSessionToken } from '../auth/session';
import { i18n } from '../i18n';
import { recordWebPluginClientDiagnostic } from './client-state';
import type {
  StagedPluginLocaleEntry,
  WebPluginContributionDriver,
} from './contribution-driver';
import {
  ensureContributionsResolved,
  registerWebPluginContributionDriver,
} from './loader';
import type {
  PluginPanelFetch,
  PluginPanelLoader,
  PluginPanelProps,
} from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace, refreshTranslations } from '@floway-dev/web-i18n';

type PluginPanelComponent = ComponentType<PluginPanelProps<any>>;

type PluginPanelEntry =
  | { readonly status: 'ready'; readonly sha256: string; readonly Component: PluginPanelComponent; readonly load?: PluginPanelLoader<any> }
  | { readonly status: 'degraded'; readonly sha256?: string };

export type PluginPanelSnapshot =
  | { readonly status: 'ready'; readonly sha256: string; readonly Component: PluginPanelComponent; readonly loadSeq: number; readonly initialData: unknown }
  | { readonly status: 'load-error'; readonly sha256: string; readonly loadSeq: number; readonly error: Error }
  | { readonly status: 'degraded'; readonly sha256?: string };

const entries = new Map<string, PluginPanelEntry>();
const renderedSnapshots = new Map<string, PluginPanelSnapshot>();
const activeLoadControllers = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let nextLoadSeq = 0;

const notifyListeners = (): void => {
  for (const listener of [...listeners]) listener();
};

const isReactComponent = (value: unknown): value is PluginPanelComponent =>
  typeof value === 'function'
  || (typeof value === 'object' && value !== null && typeof (value as { $$typeof?: unknown }).$$typeof === 'symbol');

export const pluginControlRoutesBasePath = (pluginId: string): string =>
  `/api/plugins/${encodeURIComponent(pluginId)}/ext`;

export const createPluginPanelFetch = (apiBase: string): PluginPanelFetch =>
  async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const resolved = new URL(rawUrl, window.location.href);
    if (
      resolved.origin !== window.location.origin
      || (resolved.pathname !== apiBase && !resolved.pathname.startsWith(`${apiBase}/`))
    ) {
      throw new Error(`Plugin panel fetch is restricted to same-origin requests under "${apiBase}" (got "${resolved.href}").`);
    }

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const token = getSessionToken();
    if (token) headers.set(flowaySessionHeader, token);
    return await fetch(input, { ...init, headers });
  };

const abortActiveLoad = (pluginId: string): void => {
  activeLoadControllers.get(pluginId)?.abort();
  activeLoadControllers.delete(pluginId);
};

const commitSnapshot = (pluginId: string, snapshot: PluginPanelSnapshot): void => {
  renderedSnapshots.set(pluginId, snapshot);
  notifyListeners();
};

const setDegradedPanel = (pluginId: string, sha256?: string): void => {
  abortActiveLoad(pluginId);
  const degraded = sha256 !== undefined
    ? ({ status: 'degraded', sha256 } as const)
    : ({ status: 'degraded' } as const);
  entries.set(pluginId, degraded);
  commitSnapshot(pluginId, degraded);
};

const clearPluginLocales = (pluginId: string, refresh = true): boolean => {
  const ns = pluginLocaleNamespace(pluginId);
  let removed = false;
  for (const language of Object.keys(i18n.store.data)) {
    if (i18n.hasResourceBundle(language, ns)) {
      i18n.removeResourceBundle(language, ns);
      removed = true;
    }
  }
  if (removed && refresh) refreshTranslations();
  return removed;
};

export const getPluginPanelEntryForTesting = (pluginId: string): PluginPanelEntry | undefined =>
  entries.get(pluginId);

const subscribePluginPanels = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const usePluginPanelSnapshot = (pluginId: string): PluginPanelSnapshot | undefined => {
  const getSnapshot = useCallback(() => renderedSnapshots.get(pluginId), [pluginId]);
  return useSyncExternalStore(subscribePluginPanels, getSnapshot, getSnapshot);
};

export const isPluginPanelReadyForSha256 = (pluginId: string, sha256: string): boolean =>
  renderedSnapshots.get(pluginId)?.sha256 === sha256;

export const ensurePluginPanelResolved = async (
  pluginId: string,
  options?: {
    readonly expectedSha256?: string;
    readonly registerUnknownFallback?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<void> => {
  const externalSignal = options?.signal;
  if (externalSignal?.aborted) return;

  await ensureContributionsResolved('panel', [pluginId], {
    ...(options?.registerUnknownFallback !== undefined ? { registerUnknownFallback: options.registerUnknownFallback } : {}),
    ...(options?.expectedSha256 !== undefined ? { expectedPluginSha256: { [pluginId]: options.expectedSha256 } } : {}),
  });

  if (externalSignal?.aborted) return;
  const entry = entries.get(pluginId);
  if (entry?.status !== 'ready' || entry.load === undefined) return;

  abortActiveLoad(pluginId);
  const controller = new AbortController();
  activeLoadControllers.set(pluginId, controller);
  const signal = externalSignal !== undefined
    ? AbortSignal.any([controller.signal, externalSignal])
    : controller.signal;
  const loadSeq = ++nextLoadSeq;
  const apiBase = pluginControlRoutesBasePath(pluginId);
  const isCurrent = (): boolean =>
    !signal.aborted
    && activeLoadControllers.get(pluginId) === controller
    && entries.get(pluginId) === entry;

  try {
    const data: unknown = await entry.load({
      pluginId,
      apiBase,
      fetch: createPluginPanelFetch(apiBase),
      signal,
    });
    if (!isCurrent()) return;
    commitSnapshot(pluginId, {
      status: 'ready',
      sha256: entry.sha256,
      Component: entry.Component,
      loadSeq,
      initialData: data,
    });
  } catch (error) {
    if (!isCurrent()) return;
    commitSnapshot(pluginId, {
      status: 'load-error',
      sha256: entry.sha256,
      loadSeq,
      error: error instanceof Error ? error : new Error(String(error)),
    });
  } finally {
    if (activeLoadControllers.get(pluginId) === controller) {
      activeLoadControllers.delete(pluginId);
    }
  }
};

const panelDriver: WebPluginContributionDriver = {
  type: 'panel',
  syncPolicy: 'on-demand',

  createSetupSession(pluginId, entry) {
    const declaredPanel = entry.contributions.panel !== undefined;
    let registered: { readonly Component: PluginPanelComponent; readonly load?: PluginPanelLoader<any> } | null = null;

    return {
      contextMethods: {
        registerPanel: (registration: unknown) => {
          if (!declaredPanel) {
            throw new Error(`Plugin "${pluginId}" called registerPanel() without declaring contributions.panel in manifest.json.`);
          }
          if (registered !== null) {
            throw new Error(`Plugin "${pluginId}" called registerPanel() more than once during setup().`);
          }
          if (typeof registration !== 'object' || registration === null || Array.isArray(registration)) {
            throw new Error(`Plugin "${pluginId}" registerPanel() expects a registration object { component, load? }.`);
          }
          const raw = registration as { readonly component?: unknown; readonly load?: unknown };
          if (!isReactComponent(raw.component)) {
            throw new Error(`Plugin "${pluginId}" registerPanel() expects a valid React component in registration.component.`);
          }
          if (raw.load !== undefined && typeof raw.load !== 'function') {
            throw new Error(`Plugin "${pluginId}" registerPanel() expects registration.load to be a function when provided.`);
          }
          registered = {
            Component: raw.component,
            ...(raw.load !== undefined ? { load: raw.load as PluginPanelLoader<any> } : {}),
          };
        },
      },

      commit(locales: readonly StagedPluginLocaleEntry[]) {
        if (!declaredPanel) {
          panelDriver.clearPlugin(pluginId);
          return;
        }

        abortActiveLoad(pluginId);

        if (registered === null) {
          clearPluginLocales(pluginId);
          recordWebPluginClientDiagnostic(pluginId, {
            side: 'web',
            severity: 'error',
            code: 'SETUP_THROW',
            message: `Plugin "${pluginId}" declared contributions.panel in manifest.json but did not call registerPanel() during setup().`,
            detail: 'panel',
          });
          setDegradedPanel(pluginId, entry.sha256);
          return;
        }

        const revertedPreviousLocales = clearPluginLocales(pluginId, false);
        for (const localeEntry of locales) {
          i18n.addResourceBundle(
            localeEntry.language,
            pluginLocaleNamespace(pluginId),
            structuredClone(localeEntry.bundle),
            true,
            localeEntry.overwrite,
          );
        }
        if (revertedPreviousLocales && locales.length === 0) refreshTranslations();

        entries.set(pluginId, {
          status: 'ready',
          sha256: entry.sha256,
          Component: registered.Component,
          ...(registered.load !== undefined ? { load: registered.load } : {}),
        });
        // Keep any prior rendered snapshot intact while a newly upgraded bundle's
        // async `load()` runs so in-place sha256 upgrades transition atomically.
        if (registered.load === undefined) {
          commitSnapshot(pluginId, {
            status: 'ready',
            sha256: entry.sha256,
            Component: registered.Component,
            loadSeq: ++nextLoadSeq,
            initialData: undefined,
          });
        }
      },
    };
  },

  clearPlugin(pluginId) {
    abortActiveLoad(pluginId);
    const removedEntry = entries.delete(pluginId);
    const removedSnapshot = renderedSnapshots.delete(pluginId);
    clearPluginLocales(pluginId);
    if (removedEntry || removedSnapshot) notifyListeners();
  },

  markDegraded(pluginId, entry) {
    if (entry.contributions.panel !== undefined) setDegradedPanel(pluginId, entry.sha256);
  },

  handleLanguageChange(pluginId, language, bundle, overwrite) {
    if (entries.get(pluginId)?.status === 'ready') {
      i18n.addResourceBundle(language, pluginLocaleNamespace(pluginId), structuredClone(bundle), true, overwrite);
    }
  },

  hasContributions: entry => entry.contributions.panel !== undefined,
  declaresAnyId: (entry, ids) => entry.contributions.panel !== undefined && ids.has(entry.id),
  findMissingIds: ids => ids.filter(id => !entries.has(id)),
  registerUnknownDegradedFallback: id => setDegradedPanel(id),

  resetForTesting() {
    const hadState = entries.size > 0 || renderedSnapshots.size > 0;
    for (const controller of activeLoadControllers.values()) {
      controller.abort();
    }
    activeLoadControllers.clear();
    renderedSnapshots.clear();
    nextLoadSeq = 0;
    for (const pluginId of entries.keys()) {
      clearPluginLocales(pluginId, false);
    }
    entries.clear();
    if (hadState) notifyListeners();
  },
};

registerWebPluginContributionDriver(panelDriver);
