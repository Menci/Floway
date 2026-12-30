import { useCallback, useSyncExternalStore, type ComponentType } from 'react';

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
  PluginPanelProps,
} from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace, refreshTranslations } from '@floway-dev/web-i18n';

type PluginPanelComponent = ComponentType<PluginPanelProps>;

type PluginPanelEntry =
  | {
    readonly status: 'ready';
    readonly sha256: string;
    readonly Component: PluginPanelComponent;
  }
  | { readonly status: 'degraded' };

const DEGRADED_PANEL_ENTRY: PluginPanelEntry = { status: 'degraded' };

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

export const usePluginPanelEntry = (pluginId: string): PluginPanelEntry | undefined => {
  const getSnapshot = useCallback(() => entries.get(pluginId), [pluginId]);
  return useSyncExternalStore(subscribePluginPanels, getSnapshot, getSnapshot);
};

export const ensurePluginPanelResolved = (
  pluginId: string,
  options?: {
    readonly expectedSha256?: string;
    readonly registerUnknownFallback?: boolean;
  },
): Promise<void> =>
  ensureContributionsResolved('panel', [pluginId], {
    ...(options?.registerUnknownFallback !== undefined
      ? { registerUnknownFallback: options.registerUnknownFallback }
      : {}),
    ...(options?.expectedSha256 !== undefined
      ? { expectedPluginSha256: { [pluginId]: options.expectedSha256 } }
      : {}),
  });

const panelDriver: WebPluginContributionDriver = {
  type: 'panel',
  syncPolicy: 'on-demand',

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
          entries.set(pluginId, DEGRADED_PANEL_ENTRY);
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

  markDegraded(pluginId, entry) {
    if (entry.contributions.panel === undefined) return;
    entries.set(pluginId, DEGRADED_PANEL_ENTRY);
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
    entries.set(id, DEGRADED_PANEL_ENTRY);
    notifyListeners();
  },

  resetForTesting() {
    const hadEntries = entries.size > 0;
    for (const pluginId of [...appliedLocalesByPlugin.keys()]) {
      clearPluginLocales(pluginId, false);
    }
    entries.clear();
    if (hadEntries) {
      notifyListeners();
    }
  },
};

registerWebPluginContributionDriver(panelDriver);
