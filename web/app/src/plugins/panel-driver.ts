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
  PluginDiagnosticItem,
  PluginPanelFetch,
  PluginPanelLoader,
  PluginPanelProps,
} from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace, refreshTranslations } from '@floway-dev/web-i18n';

type PluginPanelComponent = ComponentType<PluginPanelProps<any>>;

interface RawPluginPanelRegistration {
  readonly component?: unknown;
  readonly load?: unknown;
}

type PluginPanelEntry =
  | {
    readonly status: 'ready';
    readonly sha256: string;
    readonly Component: PluginPanelComponent;
    readonly load?: PluginPanelLoader<any>;
  }
  | {
    readonly status: 'degraded';
    readonly sha256?: string;
  };

export type PluginPanelSnapshot =
  | {
    readonly status: 'ready';
    readonly sha256: string;
    readonly Component: PluginPanelComponent;
    readonly loadSeq: number;
    readonly initialData: unknown;
  }
  | {
    readonly status: 'load-error';
    readonly sha256: string;
    readonly loadSeq: number;
    readonly error: Error;
  }
  | {
    readonly status: 'degraded';
    readonly sha256?: string;
  };

const UNKNOWN_DEGRADED_PANEL_ENTRY: PluginPanelEntry = { status: 'degraded' };
const UNKNOWN_DEGRADED_PANEL_SNAPSHOT: PluginPanelSnapshot = { status: 'degraded' };

const entries = new Map<string, PluginPanelEntry>();
const renderedSnapshots = new Map<string, PluginPanelSnapshot>();
const activeLoadControllers = new Map<string, AbortController>();
const loadSeqByPlugin = new Map<string, number>();
const appliedLocalesByPlugin = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

const notifyListeners = (): void => {
  for (const listener of [...listeners]) {
    listener();
  }
};

const nextLoadSeq = (pluginId: string): number => {
  const next = (loadSeqByPlugin.get(pluginId) ?? 0) + 1;
  loadSeqByPlugin.set(pluginId, next);
  return next;
};

const isReactComponent = (value: unknown): value is PluginPanelComponent =>
  typeof value === 'function'
  || (
    typeof value === 'object'
    && value !== null
    && typeof (value as { $$typeof?: unknown }).$$typeof === 'symbol'
  );

export const pluginControlRoutesBasePath = (pluginId: string): string =>
  `/api/plugins/${encodeURIComponent(pluginId)}/ext`;

export const createPluginPanelFetch = (apiBase: string): PluginPanelFetch =>
  async (input, init) => {
    const rawUrl = input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.href
        : input;
    const resolved = new URL(rawUrl, window.location.href);
    if (
      resolved.origin !== window.location.origin
      || (resolved.pathname !== apiBase && !resolved.pathname.startsWith(`${apiBase}/`))
    ) {
      throw new Error(
        `Plugin panel fetch is restricted to same-origin requests under "${apiBase}" (got "${resolved.href}").`,
      );
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const token = getSessionToken();
    if (token) {
      headers.set(flowaySessionHeader, token);
    }

    return await fetch(input, { ...init, headers });
  };

const abortActiveLoad = (pluginId: string): void => {
  const existing = activeLoadControllers.get(pluginId);
  if (existing !== undefined) {
    existing.abort();
    activeLoadControllers.delete(pluginId);
  }
};

const clearPluginLocales = (pluginId: string, refresh = true): boolean => {
  const languages = appliedLocalesByPlugin.get(pluginId);
  if (languages === undefined) return false;

  const ns = pluginLocaleNamespace(pluginId);
  for (const language of languages) {
    i18n.removeResourceBundle(language, ns);
  }
  appliedLocalesByPlugin.delete(pluginId);
  if (refresh) {
    refreshTranslations();
  }
  return true;
};

const applyPluginLocale = (
  pluginId: string,
  language: string,
  bundle: Readonly<Record<string, unknown>>,
  overwrite: boolean,
): void => {
  const ns = pluginLocaleNamespace(pluginId);
  i18n.addResourceBundle(language, ns, structuredClone(bundle), true, overwrite);
  let languages = appliedLocalesByPlugin.get(pluginId);
  if (languages === undefined) {
    languages = new Set();
    appliedLocalesByPlugin.set(pluginId, languages);
  }
  languages.add(language);
};

export const getPluginPanelEntryForTesting = (pluginId: string): PluginPanelEntry | undefined =>
  entries.get(pluginId);

const subscribePluginPanels = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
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
  if (options?.signal?.aborted) return;

  await ensureContributionsResolved('panel', [pluginId], {
    ...(options?.registerUnknownFallback !== undefined
      ? { registerUnknownFallback: options.registerUnknownFallback }
      : {}),
    ...(options?.expectedSha256 !== undefined
      ? { expectedPluginSha256: { [pluginId]: options.expectedSha256 } }
      : {}),
  });

  if (options?.signal?.aborted) return;

  const entry = entries.get(pluginId);
  if (entry?.status !== 'ready' || entry.load === undefined) return;

  abortActiveLoad(pluginId);
  const controller = new AbortController();
  activeLoadControllers.set(pluginId, controller);

  const externalSignal = options?.signal;
  const onExternalAbort = () => {
    controller.abort();
  };
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const loadSeq = nextLoadSeq(pluginId);
  const apiBase = pluginControlRoutesBasePath(pluginId);
  const panelFetch = createPluginPanelFetch(apiBase);

  const isStillCurrent = (): boolean => {
    if (controller.signal.aborted) return false;
    if (loadSeqByPlugin.get(pluginId) !== loadSeq) return false;
    const currentEntry = entries.get(pluginId);
    return currentEntry?.status === 'ready' && currentEntry.sha256 === entry.sha256;
  };

  try {
    const data: unknown = await entry.load({
      pluginId,
      apiBase,
      fetch: panelFetch,
      signal: controller.signal,
    });
    if (!isStillCurrent()) return;
    renderedSnapshots.set(pluginId, {
      status: 'ready',
      sha256: entry.sha256,
      Component: entry.Component,
      loadSeq,
      initialData: data,
    });
    notifyListeners();
  } catch (error) {
    if (!isStillCurrent()) return;
    const normalized = error instanceof Error ? error : new Error(String(error));
    renderedSnapshots.set(pluginId, {
      status: 'load-error',
      sha256: entry.sha256,
      loadSeq,
      error: normalized,
    });
    notifyListeners();
  } finally {
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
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
    let registered: {
      readonly Component: PluginPanelComponent;
      readonly load?: PluginPanelLoader<any>;
    } | null = null;

    return {
      contextMethods: {
        registerPanel: (registration: unknown) => {
          if (!declaredPanel) {
            throw new Error(
              `Plugin "${pluginId}" called registerPanel() without declaring contributions.panel in manifest.json.`,
            );
          }
          if (registered !== null) {
            throw new Error(
              `Plugin "${pluginId}" called registerPanel() more than once during setup().`,
            );
          }
          if (
            typeof registration !== 'object'
            || registration === null
            || Array.isArray(registration)
          ) {
            throw new Error(
              `Plugin "${pluginId}" registerPanel() expects a registration object { component, load? }.`,
            );
          }
          const raw = registration as RawPluginPanelRegistration;
          if (!isReactComponent(raw.component)) {
            throw new Error(
              `Plugin "${pluginId}" registerPanel() expects a valid React component in registration.component.`,
            );
          }
          if (raw.load !== undefined && typeof raw.load !== 'function') {
            throw new Error(
              `Plugin "${pluginId}" registerPanel() expects registration.load to be a function when provided.`,
            );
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
          const diagnostic: PluginDiagnosticItem = {
            side: 'web',
            severity: 'error',
            code: 'SETUP_THROW',
            message: `Plugin "${pluginId}" declared contributions.panel in manifest.json but did not call registerPanel() during setup().`,
            detail: 'panel',
          };
          recordWebPluginClientDiagnostic(pluginId, diagnostic);
          const degraded = { status: 'degraded', sha256: entry.sha256 } as const;
          entries.set(pluginId, degraded);
          renderedSnapshots.set(pluginId, degraded);
          notifyListeners();
          return;
        }

        const revertedPreviousLocales = clearPluginLocales(pluginId, false);
        for (const localeEntry of locales) {
          applyPluginLocale(pluginId, localeEntry.language, localeEntry.bundle, localeEntry.overwrite);
        }
        if (revertedPreviousLocales && locales.length === 0) {
          refreshTranslations();
        }

        entries.set(pluginId, {
          status: 'ready',
          sha256: entry.sha256,
          Component: registered.Component,
          ...(registered.load !== undefined ? { load: registered.load } : {}),
        });
        // Keep any prior rendered snapshot intact while a newly upgraded bundle's
        // async `load()` runs so in-place sha256 upgrades transition atomically.
        if (registered.load === undefined) {
          renderedSnapshots.set(pluginId, {
            status: 'ready',
            sha256: entry.sha256,
            Component: registered.Component,
            loadSeq: nextLoadSeq(pluginId),
            initialData: undefined,
          });
          notifyListeners();
        }
      },
    };
  },

  clearPlugin(pluginId) {
    abortActiveLoad(pluginId);
    const removedEntry = entries.delete(pluginId);
    const removedSnapshot = renderedSnapshots.delete(pluginId);
    clearPluginLocales(pluginId);
    if (removedEntry || removedSnapshot) {
      notifyListeners();
    }
  },

  markDegraded(pluginId, entry) {
    if (entry.contributions.panel === undefined) return;
    abortActiveLoad(pluginId);
    const degraded = { status: 'degraded', sha256: entry.sha256 } as const;
    entries.set(pluginId, degraded);
    renderedSnapshots.set(pluginId, degraded);
    notifyListeners();
  },

  handleLanguageChange(pluginId, language, bundle, overwrite) {
    if (entries.get(pluginId)?.status !== 'ready') return;
    applyPluginLocale(pluginId, language, bundle, overwrite);
  },

  hasContributions(entry) {
    return entry.contributions.panel !== undefined;
  },

  declaresAnyId(entry, ids) {
    return entry.contributions.panel !== undefined && ids.has(entry.id);
  },

  findMissingIds(ids) {
    return ids.filter(id => !entries.has(id));
  },

  registerUnknownDegradedFallback(id) {
    abortActiveLoad(id);
    entries.set(id, UNKNOWN_DEGRADED_PANEL_ENTRY);
    renderedSnapshots.set(id, UNKNOWN_DEGRADED_PANEL_SNAPSHOT);
    notifyListeners();
  },

  resetForTesting() {
    const hadState = entries.size > 0 || renderedSnapshots.size > 0;
    for (const controller of activeLoadControllers.values()) {
      controller.abort();
    }
    activeLoadControllers.clear();
    renderedSnapshots.clear();
    loadSeqByPlugin.clear();
    for (const pluginId of [...appliedLocalesByPlugin.keys()]) {
      clearPluginLocales(pluginId, false);
    }
    entries.clear();
    if (hadState) {
      notifyListeners();
    }
  },
};

registerWebPluginContributionDriver(panelDriver);
