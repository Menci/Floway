import { useCallback, useSyncExternalStore, type ComponentType } from 'react';

import type { authFetch } from '../api/auth-fetch';
import { i18n } from '../i18n';
import { recordWebPluginClientDiagnostic } from './client-state';
import type {
  StagedPluginLocaleEntry,
  WebPluginContributionDriver,
} from './contribution-driver';
import {
  pluginLocaleNamespace,
  type PluginDiagnosticItem,
  type PluginPanelProps as SharedPluginPanelProps,
} from '@floway-dev/gateway-plugins-shared';
import { refreshTranslations } from '@floway-dev/web-i18n';

export type PluginPanelFetch = typeof authFetch;
export type PluginPanelProps = SharedPluginPanelProps<PluginPanelFetch>;
export type PluginPanelComponent = ComponentType<PluginPanelProps>;

export type PluginPanelEntry =
  | {
    readonly status: 'ready';
    readonly pluginId: string;
    readonly sha256: string;
    readonly Component: PluginPanelComponent;
  }
  | {
    readonly status: 'degraded';
    readonly pluginId: string;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  };

const entries = new Map<string, PluginPanelEntry>();
const appliedLocalesByPlugin = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

const notifyListeners = (): void => {
  for (const listener of [...listeners]) {
    listener();
  }
};

const clearPluginLocales = (pluginId: string, refresh = true): boolean => {
  const languages = appliedLocalesByPlugin.get(pluginId);
  if (languages === undefined || languages.size === 0) return false;

  const ns = pluginLocaleNamespace(pluginId);
  let changed = false;
  for (const language of languages) {
    if (i18n.hasResourceBundle(language, ns)) {
      i18n.removeResourceBundle(language, ns);
      changed = true;
    }
  }
  appliedLocalesByPlugin.delete(pluginId);
  if (changed && refresh) {
    refreshTranslations();
  }
  return changed;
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

export const getPluginPanelEntry = (pluginId: string): PluginPanelEntry | undefined =>
  entries.get(pluginId);

export const subscribePluginPanels = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const usePluginPanelEntry = (pluginId: string | null): PluginPanelEntry | undefined => {
  const getSnapshot = useCallback(
    () => (pluginId === null ? undefined : entries.get(pluginId)),
    [pluginId],
  );
  return useSyncExternalStore(subscribePluginPanels, getSnapshot, getSnapshot);
};

export const panelDriver: WebPluginContributionDriver = {
  type: 'panel',

  createSetupSession(pluginId, entry) {
    const declaredPanel = entry.contributions.panel !== undefined;
    let registered: PluginPanelComponent | null = null;

    return {
      contextMethods: {
        registerPanel: (component: PluginPanelComponent) => {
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
          if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
            throw new Error(
              `Plugin "${pluginId}" registerPanel() expects a React component.`,
            );
          }
          registered = component;
        },
      },

      commit(locales: readonly StagedPluginLocaleEntry[]) {
        if (!declaredPanel) {
          panelDriver.clearPlugin(pluginId);
          return;
        }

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
          entries.set(pluginId, {
            status: 'degraded',
            pluginId,
            diagnostics: [diagnostic],
          });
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
          pluginId,
          sha256: entry.sha256,
          Component: registered,
        });
        notifyListeners();
      },
    };
  },

  clearPlugin(pluginId) {
    const removedEntry = entries.delete(pluginId);
    clearPluginLocales(pluginId);
    if (removedEntry) {
      notifyListeners();
    }
  },

  markDegraded(pluginId, entry, diagnostics) {
    if (entry.contributions.panel === undefined) {
      panelDriver.clearPlugin(pluginId);
      return;
    }
    clearPluginLocales(pluginId);
    entries.set(pluginId, {
      status: 'degraded',
      pluginId,
      diagnostics,
    });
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
    if (!entries.has(id)) {
      entries.set(id, {
        status: 'degraded',
        pluginId: id,
        diagnostics: [],
      });
      notifyListeners();
    }
  },

  resetForTesting() {
    const hadEntries = entries.size > 0;
    for (const pluginId of [...appliedLocalesByPlugin.keys()]) {
      clearPluginLocales(pluginId, false);
    }
    entries.clear();
    appliedLocalesByPlugin.clear();
    if (hadEntries) {
      notifyListeners();
    }
  },
};
