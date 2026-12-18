import { api, authFetch, callApi } from '../api/client';
import { i18n } from '../i18n';
import {
  commitWebPluginClientState,
  getWebPluginClientState,
  recordWebPluginClientDiagnostic,
  resetWebPluginClientStateForTesting,
  type WebPluginClientEntryState,
  type WebPluginClientStatus,
} from './client-state';
import type {
  StagedPluginLocaleEntry,
  WebPluginContributionDriver,
  WebPluginContributionSetupSession,
} from './contribution-driver';
import {
  arePluginDiagnosticsEqual,
  instantiatePluginFactory,
  mergePluginDiagnostics,
  type HostImportFn,
  type PluginBaseContext,
  type PluginDiagnosticItem,
  type PluginServerStatus,
  type PluginWebRuntimeEntry,
} from '@floway-dev/gateway-plugins-shared';

type WebPluginEvaluator = (source: string) => Promise<Record<string, unknown>>;
type LoadableWebRuntimeEntry = PluginWebRuntimeEntry & { readonly entryUrl: string };

type TrackedPluginRecord =
  | {
    readonly status: 'loaded';
    readonly abortController: AbortController;
    readonly sha256: string;
    readonly entryUrl: string;
    readonly styleUrls: readonly string[];
    readonly localeUrls: Readonly<Record<string, string>>;
    readonly englishLocaleData: Readonly<Record<string, unknown>> | null;
    readonly loadedLocales: Set<string>;
    readonly pendingLocales: Map<string, Promise<void>>;
  }
  | {
    readonly status: 'incompatible';
    readonly sha256: string;
    readonly serverStatus: PluginServerStatus;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  }
  | { readonly status: 'failed' };

const PLUGIN_STYLE_ATTR = 'data-floway-plugin';

const contributionDrivers: WebPluginContributionDriver[] = [];

export const registerWebPluginContributionDriver = (
  driver: WebPluginContributionDriver,
): void => {
  if (contributionDrivers.some(existing => existing.type === driver.type)) return;
  contributionDrivers.push(driver);
};

const defaultEvaluateWebPluginModule: WebPluginEvaluator = async source => {
  const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try {
    return (await import(/* @vite-ignore */ blobUrl)) as Record<string, unknown>;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
};

let activeEvaluator: WebPluginEvaluator = defaultEvaluateWebPluginModule;
let hostImportPromise: Promise<HostImportFn> | null = null;
const trackedPlugins = new Map<string, TrackedPluginRecord>();
let languageListenerAttached = false;
let inFlightSync: Promise<void> | null = null;
let queuedSync: Promise<void> | null = null;

const getHostImport = (): Promise<HostImportFn> => {
  hostImportPromise ??= import('./host-modules')
    .then(({ HOST_WEB_IMPORT }) => HOST_WEB_IMPORT)
    .catch((error: unknown) => {
      hostImportPromise = null;
      throw error;
    });
  return hostImportPromise;
};

const removePluginStyles = (pluginId: string): void => {
  for (const element of document.head.querySelectorAll(`style[${PLUGIN_STYLE_ATTR}]`)) {
    if (element.getAttribute(PLUGIN_STYLE_ATTR) === pluginId) {
      element.remove();
    }
  }
};

const mountPluginStyles = (pluginId: string, stylesheets: readonly string[]): void => {
  removePluginStyles(pluginId);
  for (const css of stylesheets) {
    const style = document.createElement('style');
    style.setAttribute(PLUGIN_STYLE_ATTR, pluginId);
    style.textContent = css;
    document.head.appendChild(style);
  }
};

const clearPluginRuntime = (pluginId: string): void => {
  const tracked = trackedPlugins.get(pluginId);
  if (tracked?.status === 'loaded') tracked.abortController.abort();
  removePluginStyles(pluginId);
  for (const driver of contributionDrivers) {
    driver.clearPlugin(pluginId);
  }
};

const fetchLocaleData = async (
  url: string,
  language: string,
  signal: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> => {
  const response = await authFetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch plugin locale "${language}" from "${url}" (HTTP ${response.status})`);
  }
  const parsed: unknown = await response.json();
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Plugin locale "${language}" from "${url}" must be a JSON object`);
  }
  return parsed as Readonly<Record<string, unknown>>;
};

const fetchStagedLocales = async (
  localeUrls: Readonly<Record<string, string>>,
  activeLanguage: string,
  signal: AbortSignal,
): Promise<{
  readonly entries: readonly StagedPluginLocaleEntry[];
  readonly englishBundle: Readonly<Record<string, unknown>> | null;
  readonly loadedLanguages: Set<string>;
}> => {
  const englishUrl = localeUrls.en;
  const activeUrl = activeLanguage !== 'en' ? localeUrls[activeLanguage] : undefined;

  const [englishBundle, activeBundle] = await Promise.all([
    englishUrl !== undefined ? fetchLocaleData(englishUrl, 'en', signal) : Promise.resolve(null),
    activeUrl !== undefined ? fetchLocaleData(activeUrl, activeLanguage, signal) : Promise.resolve(null),
  ]);

  const entries: StagedPluginLocaleEntry[] = [];
  const loadedLanguages = new Set<string>();

  if (englishBundle !== null) {
    entries.push({ language: 'en', bundle: englishBundle, overwrite: true });
    loadedLanguages.add('en');
  }

  if (activeLanguage !== 'en') {
    if (activeBundle !== null) {
      entries.push({ language: activeLanguage, bundle: activeBundle, overwrite: true });
      loadedLanguages.add(activeLanguage);
    } else if (englishBundle !== null) {
      entries.push({ language: activeLanguage, bundle: englishBundle, overwrite: false });
      loadedLanguages.add(activeLanguage);
    }
  }

  return {
    entries,
    englishBundle,
    loadedLanguages,
  };
};

const ensureTrackedPluginLocale = (pluginId: string, language: string): Promise<void> => {
  const tracked = trackedPlugins.get(pluginId);
  if (tracked?.status !== 'loaded') return Promise.resolve();
  if (tracked.loadedLocales.has(language)) return Promise.resolve();

  const existingPending = tracked.pendingLocales.get(language);
  if (existingPending !== undefined) return existingPending;

  const { abortController } = tracked;
  const url = tracked.localeUrls[language];

  if (url === undefined) {
    if (tracked.englishLocaleData !== null) {
      for (const driver of contributionDrivers) {
        driver.handleLanguageChange(pluginId, language, tracked.englishLocaleData, false);
      }
    }
    tracked.loadedLocales.add(language);
    return Promise.resolve();
  }

  const task = (async () => {
    try {
      const data = await fetchLocaleData(url, language, abortController.signal);
      if (abortController.signal.aborted) {
        return;
      }
      for (const driver of contributionDrivers) {
        driver.handleLanguageChange(pluginId, language, data, true);
      }
      tracked.loadedLocales.add(language);
    } catch (error) {
      if (abortController.signal.aborted) {
        return;
      }
      const normalized = error instanceof Error ? error : new Error(String(error));
      recordWebPluginClientDiagnostic(pluginId, {
        side: 'web',
        severity: 'warning',
        code: 'LOAD_THROW',
        message: normalized.message,
        ...(normalized.stack !== undefined ? { detail: normalized.stack } : {}),
      });
    } finally {
      tracked.pendingLocales.delete(language);
    }
  })();

  tracked.pendingLocales.set(language, task);
  return task;
};

const ensureLanguageListener = (): void => {
  if (languageListenerAttached) return;
  languageListenerAttached = true;
  i18n.on('languageChanged', nextLanguage => {
    for (const pluginId of trackedPlugins.keys()) {
      void ensureTrackedPluginLocale(pluginId, nextLanguage);
    }
  });
};

const sameStringArray = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const sameStringRecord = (
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every(key => left[key] === right[key]);
};

const isLoadableWebEntry = (entry: PluginWebRuntimeEntry): entry is LoadableWebRuntimeEntry =>
  (entry.status === 'compatible' || entry.status === 'warning') && entry.entryUrl !== null;

const needsRuntimeLoad = (entry: LoadableWebRuntimeEntry): boolean => {
  const previous = trackedPlugins.get(entry.id);
  return !(
    previous?.status === 'loaded'
    && previous.sha256 === entry.sha256
    && previous.entryUrl === entry.entryUrl
    && sameStringArray(previous.styleUrls, entry.styleUrls)
    && sameStringRecord(previous.localeUrls, entry.localeUrls)
  );
};

const fetchStylesheets = (
  styleUrls: readonly string[],
  signal: AbortSignal,
): Promise<readonly string[]> =>
  Promise.all(
    styleUrls.map(async styleUrl => {
      const response = await authFetch(styleUrl, { signal });
      if (!response.ok) {
        throw new Error(`Failed to fetch plugin stylesheet "${styleUrl}" (HTTP ${response.status})`);
      }
      return await response.text();
    }),
  );

const fetchEntrySource = async (entryUrl: string, signal: AbortSignal): Promise<string> => {
  const response = await authFetch(entryUrl, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch plugin entry "${entryUrl}" (HTTP ${response.status})`);
  }
  return await response.text();
};

const loadSingleWebPlugin = async (
  entry: LoadableWebRuntimeEntry,
): Promise<WebPluginClientEntryState> => {
  const previous = trackedPlugins.get(entry.id);
  if (previous?.status === 'loaded') previous.abortController.abort();

  const abortController = new AbortController();
  let stage: 'load' | 'setup' = 'load';

  try {
    const [stylesheets, localeResult, source, hostImport] = await Promise.all([
      fetchStylesheets(entry.styleUrls, abortController.signal),
      fetchStagedLocales(entry.localeUrls, i18n.language, abortController.signal),
      fetchEntrySource(entry.entryUrl, abortController.signal),
      getHostImport(),
    ]);

    const evaluated = await activeEvaluator(source);
    const pluginModule = instantiatePluginFactory<PluginBaseContext>(
      'web',
      entry.id,
      evaluated,
      hostImport,
    );

    stage = 'setup';
    const sessions: WebPluginContributionSetupSession[] = [];
    const ctx: PluginBaseContext & Record<string, unknown> = { pluginId: entry.id };
    for (const driver of contributionDrivers) {
      const session = driver.createSetupSession(entry.id, entry);
      Object.assign(ctx, session.contextMethods);
      sessions.push(session);
    }
    await pluginModule.setup(ctx);

    const loadedEntry: WebPluginClientEntryState = {
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'loaded',
      serverStatus: entry.serverStatus,
      diagnostics: entry.diagnostics,
    };
    // Publish client entry state before committing contribution overlays so
    // synchronous registry subscribers observe authoritative serverStatus.
    commitWebPluginClientState({
      plugins: {
        ...getWebPluginClientState().plugins,
        [entry.id]: loadedEntry,
      },
    });

    for (const session of sessions) {
      session.commit(localeResult.entries);
    }
    mountPluginStyles(entry.id, stylesheets);

    trackedPlugins.set(entry.id, {
      status: 'loaded',
      abortController,
      sha256: entry.sha256,
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      englishLocaleData: localeResult.englishBundle,
      loadedLocales: localeResult.loadedLanguages,
      pendingLocales: new Map(),
    });

    const latest = getWebPluginClientState().plugins[entry.id];
    return latest !== undefined && latest.sha256 === entry.sha256 ? latest : loadedEntry;
  } catch (error) {
    abortController.abort();
    clearPluginRuntime(entry.id);

    const normalized = error instanceof Error ? error : new Error(String(error));
    const clientDiagnostic: PluginDiagnosticItem = {
      side: 'web',
      severity: 'error',
      code: stage === 'setup' ? 'SETUP_THROW' : 'LOAD_THROW',
      message: normalized.message,
      ...(normalized.stack !== undefined ? { detail: normalized.stack } : {}),
    };
    const combinedDiagnostics = [...entry.diagnostics, clientDiagnostic];
    const failedEntry: WebPluginClientEntryState = {
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'failed',
      serverStatus: entry.serverStatus,
      diagnostics: combinedDiagnostics,
    };
    commitWebPluginClientState({
      plugins: {
        ...getWebPluginClientState().plugins,
        [entry.id]: failedEntry,
      },
    });
    for (const driver of contributionDrivers) {
      driver.markDegraded(entry.id, entry, combinedDiagnostics);
    }

    trackedPlugins.set(entry.id, { status: 'failed' });

    return failedEntry;
  }
};

const isSameClientEntry = (
  left: WebPluginClientEntryState | undefined,
  right: WebPluginClientEntryState,
): boolean =>
  left !== undefined
  && left.pluginId === right.pluginId
  && left.sha256 === right.sha256
  && left.status === right.status
  && left.serverStatus === right.serverStatus
  && arePluginDiagnosticsEqual(left.diagnostics, right.diagnostics);

const runSyncWebPlugins = async (): Promise<void> => {
  ensureLanguageListener();

  const result = await callApi(() => api.api.plugins['web-runtime'].$get());
  if (result.error) {
    const syncError = result.error.message || (result.error.status > 0 ? `HTTP ${result.error.status}` : 'Unknown error');
    console.error('[plugins] failed to sync web plugins:', result.error.cause ?? result.error);
    commitWebPluginClientState({ syncError });
    return;
  }

  const payload = result.data;
  if (!Array.isArray(payload?.plugins)) {
    const syncError = 'Invalid /api/plugins/web-runtime response payload';
    console.error('[plugins] failed to sync web plugins:', syncError);
    commitWebPluginClientState({ syncError });
    return;
  }

  const previousClientPlugins = getWebPluginClientState().plugins;
  const nextIds = new Set(payload.plugins.map(entry => entry.id));
  let pluginsChanged = false;

  for (const pluginId of [...trackedPlugins.keys()]) {
    if (nextIds.has(pluginId)) continue;
    clearPluginRuntime(pluginId);
    trackedPlugins.delete(pluginId);
  }

  // Also clear any orphaned client-state entries (e.g. recorded before sync).
  for (const pluginId of Object.keys(previousClientPlugins)) {
    if (!nextIds.has(pluginId)) {
      pluginsChanged = true;
      break;
    }
  }

  const nextClientPlugins: Record<string, WebPluginClientEntryState> = {};

  for (const entry of payload.plugins) {
    if (!isLoadableWebEntry(entry)) {
      const previous = trackedPlugins.get(entry.id);
      const unchangedIncompatible =
        previous?.status === 'incompatible'
        && previous.sha256 === entry.sha256
        && previous.serverStatus === entry.serverStatus
        && arePluginDiagnosticsEqual(previous.diagnostics, entry.diagnostics);

      const clientEntry: WebPluginClientEntryState = {
        pluginId: entry.id,
        sha256: entry.sha256,
        status: 'incompatible',
        serverStatus: entry.serverStatus,
        diagnostics: entry.diagnostics,
      };
      if (!unchangedIncompatible) {
        clearPluginRuntime(entry.id);
        commitWebPluginClientState({
          plugins: {
            ...getWebPluginClientState().plugins,
            [entry.id]: clientEntry,
          },
        });
        for (const driver of contributionDrivers) {
          driver.markDegraded(entry.id, entry, entry.diagnostics);
        }
        trackedPlugins.set(entry.id, {
          status: 'incompatible',
          sha256: entry.sha256,
          serverStatus: entry.serverStatus,
          diagnostics: entry.diagnostics,
        });
      }

      nextClientPlugins[entry.id] = clientEntry;
      if (!isSameClientEntry(previousClientPlugins[entry.id], clientEntry)) {
        pluginsChanged = true;
      }
      continue;
    }

    if (!needsRuntimeLoad(entry)) {
      await ensureTrackedPluginLocale(entry.id, i18n.language);

      const latestClientEntry = getWebPluginClientState().plugins[entry.id];
      const mergedDiagnostics = mergePluginDiagnostics(
        entry.diagnostics,
        latestClientEntry.diagnostics,
      );
      const preservedStatus: WebPluginClientStatus =
        latestClientEntry.status === 'failed' ? 'failed' : 'loaded';

      const clientEntry: WebPluginClientEntryState = {
        pluginId: entry.id,
        sha256: entry.sha256,
        status: preservedStatus,
        serverStatus: entry.serverStatus,
        diagnostics: mergedDiagnostics,
      };
      nextClientPlugins[entry.id] = clientEntry;
      if (!isSameClientEntry(previousClientPlugins[entry.id], clientEntry)) {
        pluginsChanged = true;
      }
      continue;
    }

    const loadedEntry = await loadSingleWebPlugin(entry);
    nextClientPlugins[entry.id] = loadedEntry;
    if (!isSameClientEntry(previousClientPlugins[entry.id], loadedEntry)) {
      pluginsChanged = true;
    }
  }

  commitWebPluginClientState({
    synced: true,
    syncError: null,
    ...(pluginsChanged ? { plugins: nextClientPlugins } : {}),
  });
};

const startSyncPass = (): Promise<void> => {
  const pass = runSyncWebPlugins().finally(() => {
    if (inFlightSync === pass) {
      inFlightSync = null;
    }
  });
  inFlightSync = pass;
  return pass;
};

export const syncWebPlugins = (): Promise<void> => {
  if (inFlightSync === null) {
    return startSyncPass();
  }
  if (queuedSync === null) {
    const waiting = inFlightSync.then(
      () => {
        queuedSync = null;
        return startSyncPass();
      },
      () => {
        queuedSync = null;
        return startSyncPass();
      },
    );
    queuedSync = waiting;
  }
  return queuedSync;
};

export const ensureWebPluginsSynced = (): Promise<void> => {
  if (getWebPluginClientState().synced) return Promise.resolve();
  return inFlightSync ?? syncWebPlugins();
};

export const ensureContributionsResolved = async (
  driverType: string,
  ids: readonly string[],
): Promise<void> => {
  const driver = contributionDrivers.find(candidate => candidate.type === driverType);
  if (driver === undefined) {
    throw new Error(`Web plugin contribution driver "${driverType}" is not registered.`);
  }

  const missing = driver.findMissingIds(ids);
  if (missing.length === 0) return;

  await (inFlightSync ?? syncWebPlugins());

  for (const id of driver.findMissingIds(missing)) {
    driver.registerUnknownDegradedFallback(id);
  }
};

export const setWebPluginEvaluatorForTesting = (evaluator: WebPluginEvaluator): void => {
  activeEvaluator = evaluator;
};

export const resetWebPluginsForTesting = (): void => {
  for (const [pluginId, tracked] of trackedPlugins) {
    if (tracked.status === 'loaded') tracked.abortController.abort();
    removePluginStyles(pluginId);
  }
  trackedPlugins.clear();
  for (const driver of contributionDrivers) {
    driver.resetForTesting();
  }
  resetWebPluginClientStateForTesting();
  activeEvaluator = defaultEvaluateWebPluginModule;
  hostImportPromise = null;
  inFlightSync = null;
  queuedSync = null;
};
