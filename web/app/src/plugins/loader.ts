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
  | {
    readonly status: 'failed';
    readonly sha256: string;
  };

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
const activeLoadControllers = new Map<string, AbortController>();
const unknownFallbackIdsByDriver = new Map<string, Set<string>>();
let cachedManifest: readonly PluginWebRuntimeEntry[] | null = null;
let inFlightManifestFetch: Promise<readonly PluginWebRuntimeEntry[] | null> | null = null;
const inFlightPluginSettles = new Map<string, Promise<WebPluginClientEntryState | null>>();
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
  const activeLoad = activeLoadControllers.get(pluginId);
  if (activeLoad !== undefined) {
    activeLoad.abort();
    activeLoadControllers.delete(pluginId);
  }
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

const hasOnlyOnDemandContributions = (entry: PluginWebRuntimeEntry): boolean => {
  const activeDrivers = contributionDrivers.filter(driver => driver.hasContributions(entry));
  return activeDrivers.length > 0 && activeDrivers.every(driver => driver.syncPolicy === 'on-demand');
};

const recordUnknownFallbackId = (driverType: string, id: string): void => {
  let pending = unknownFallbackIdsByDriver.get(driverType);
  if (pending === undefined) {
    pending = new Set<string>();
    unknownFallbackIdsByDriver.set(driverType, pending);
  }
  pending.add(id);
};

const pruneUnknownFallbackIdsForEntry = (entry: PluginWebRuntimeEntry): void => {
  for (const driver of contributionDrivers) {
    const pending = unknownFallbackIdsByDriver.get(driver.type);
    if (pending === undefined) continue;
    for (const id of [...pending]) {
      if (driver.declaresAnyId(entry, new Set([id]))) {
        pending.delete(id);
      }
    }
    if (pending.size === 0) {
      unknownFallbackIdsByDriver.delete(driver.type);
    }
  }
};

const hasPendingUnknownFallback = (entry: PluginWebRuntimeEntry): boolean =>
  contributionDrivers.some(driver => {
    if (driver.syncPolicy !== 'on-demand') return false;
    const pending = unknownFallbackIdsByDriver.get(driver.type);
    return pending !== undefined && driver.declaresAnyId(entry, pending);
  });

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
): Promise<WebPluginClientEntryState | null> => {
  const previous = trackedPlugins.get(entry.id);
  if (previous?.status === 'loaded') previous.abortController.abort();

  const abortController = new AbortController();
  activeLoadControllers.set(entry.id, abortController);
  let stage: 'load' | 'setup' = 'load';

  try {
    const [stylesheets, localeResult, source, hostImport] = await Promise.all([
      fetchStylesheets(entry.styleUrls, abortController.signal),
      fetchStagedLocales(entry.localeUrls, i18n.language, abortController.signal),
      fetchEntrySource(entry.entryUrl, abortController.signal),
      getHostImport(),
    ]);
    if (abortController.signal.aborted) return null;

    const evaluated = await activeEvaluator(source);
    if (abortController.signal.aborted) return null;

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
    if (abortController.signal.aborted) return null;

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

    return getWebPluginClientState().plugins[entry.id]!;
  } catch (error) {
    if (abortController.signal.aborted) return null;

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

    trackedPlugins.set(entry.id, { status: 'failed', sha256: entry.sha256 });

    return failedEntry;
  } finally {
    if (activeLoadControllers.get(entry.id) === abortController) {
      activeLoadControllers.delete(entry.id);
    }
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

const reconcileRemovedPlugins = (entries: readonly PluginWebRuntimeEntry[]): void => {
  const nextIds = new Set(entries.map(entry => entry.id));
  const candidateIds = new Set<string>([
    ...trackedPlugins.keys(),
    ...activeLoadControllers.keys(),
  ]);
  for (const pluginId of candidateIds) {
    if (nextIds.has(pluginId)) continue;
    clearPluginRuntime(pluginId);
    trackedPlugins.delete(pluginId);
  }

  const previousClientPlugins = getWebPluginClientState().plugins;
  let removedFromClientState = false;
  for (const pluginId of Object.keys(previousClientPlugins)) {
    if (!nextIds.has(pluginId)) {
      removedFromClientState = true;
      break;
    }
  }
  if (removedFromClientState) {
    const nextClientPlugins: Record<string, WebPluginClientEntryState> = {};
    for (const [pluginId, clientEntry] of Object.entries(previousClientPlugins)) {
      if (nextIds.has(pluginId)) {
        nextClientPlugins[pluginId] = clientEntry;
      }
    }
    commitWebPluginClientState({ plugins: nextClientPlugins });
  }
};

const fetchWebRuntimeManifest = (): Promise<readonly PluginWebRuntimeEntry[] | null> => {
  if (inFlightManifestFetch !== null) return inFlightManifestFetch;

  ensureLanguageListener();
  const task = (async (): Promise<readonly PluginWebRuntimeEntry[] | null> => {
    const result = await callApi(() => api.api.plugins['web-runtime'].$get());
    if (result.error) {
      const syncError = result.error.message || (result.error.status > 0 ? `HTTP ${result.error.status}` : 'Unknown error');
      console.error('[plugins] failed to sync web plugins:', result.error.cause ?? result.error);
      commitWebPluginClientState({ syncError });
      return null;
    }

    const payload = result.data;
    if (!Array.isArray(payload?.plugins)) {
      const syncError = 'Invalid /api/plugins/web-runtime response payload';
      console.error('[plugins] failed to sync web plugins:', syncError);
      commitWebPluginClientState({ syncError });
      return null;
    }

    cachedManifest = payload.plugins;
    reconcileRemovedPlugins(payload.plugins);
    commitWebPluginClientState({ syncError: null });
    return payload.plugins;
  })().finally(() => {
    if (inFlightManifestFetch === task) {
      inFlightManifestFetch = null;
    }
  });

  inFlightManifestFetch = task;
  return task;
};

const ensureManifestLoaded = async (
  forceRefresh: boolean,
): Promise<{ readonly entries: readonly PluginWebRuntimeEntry[] | null; readonly refreshed: boolean }> => {
  if (inFlightManifestFetch !== null) {
    return { entries: await inFlightManifestFetch, refreshed: true };
  }
  if (!forceRefresh && cachedManifest !== null) {
    return { entries: cachedManifest, refreshed: false };
  }
  return { entries: await fetchWebRuntimeManifest(), refreshed: true };
};

const settleWebRuntimeEntryNow = async (
  entry: PluginWebRuntimeEntry,
): Promise<WebPluginClientEntryState | null> => {
  pruneUnknownFallbackIdsForEntry(entry);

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

    return clientEntry;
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

    const resolved: WebPluginClientEntryState = {
      pluginId: entry.id,
      sha256: entry.sha256,
      status: preservedStatus,
      serverStatus: entry.serverStatus,
      diagnostics: mergedDiagnostics,
    };
    if (!isSameClientEntry(latestClientEntry, resolved)) {
      commitWebPluginClientState({
        plugins: {
          ...getWebPluginClientState().plugins,
          [entry.id]: resolved,
        },
      });
    }
    return resolved;
  }

  return await loadSingleWebPlugin(entry);
};

const settleWebRuntimeEntry = (
  entry: PluginWebRuntimeEntry,
): Promise<WebPluginClientEntryState | null> => {
  const existing = inFlightPluginSettles.get(entry.id);
  if (existing !== undefined) {
    return existing.then(() => settleWebRuntimeEntry(entry));
  }
  const task = settleWebRuntimeEntryNow(entry).finally(() => {
    if (inFlightPluginSettles.get(entry.id) === task) {
      inFlightPluginSettles.delete(entry.id);
    }
  });
  inFlightPluginSettles.set(entry.id, task);
  return task;
};

const removeClientStatePlugin = (pluginId: string): void => {
  const { [pluginId]: _removed, ...rest } = getWebPluginClientState().plugins;
  commitWebPluginClientState({ plugins: rest });
};

const runSyncWebPlugins = async (): Promise<void> => {
  const entries = await fetchWebRuntimeManifest();
  if (entries === null) return;

  const resolvedEntries = await Promise.all(
    entries.map(async entry => {
      if (!isLoadableWebEntry(entry) || !hasOnlyOnDemandContributions(entry)) {
        return await settleWebRuntimeEntry(entry);
      }

      if (inFlightPluginSettles.has(entry.id)) {
        return await settleWebRuntimeEntry(entry);
      }

      const previous = trackedPlugins.get(entry.id);
      if (previous === undefined) {
        return hasPendingUnknownFallback(entry)
          ? await settleWebRuntimeEntry(entry)
          : null;
      }

      if (previous.status === 'incompatible') {
        clearPluginRuntime(entry.id);
        trackedPlugins.delete(entry.id);
        removeClientStatePlugin(entry.id);
        return null;
      }

      if (previous.status === 'failed' && previous.sha256 === entry.sha256) {
        return null;
      }

      return await settleWebRuntimeEntry(entry);
    }),
  );

  const currentClientPlugins = getWebPluginClientState().plugins;
  const presentIds = new Set(entries.map(entry => entry.id));
  const nextClientPlugins: Record<string, WebPluginClientEntryState> = {};
  for (const [pluginId, clientEntry] of Object.entries(currentClientPlugins)) {
    if (presentIds.has(pluginId)) {
      nextClientPlugins[pluginId] = clientEntry;
    }
  }
  for (const clientEntry of resolvedEntries) {
    if (clientEntry !== null) {
      nextClientPlugins[clientEntry.pluginId] = clientEntry;
    }
  }

  let pluginsChanged = Object.keys(currentClientPlugins).length !== Object.keys(nextClientPlugins).length;
  if (!pluginsChanged) {
    for (const [pluginId, clientEntry] of Object.entries(nextClientPlugins)) {
      if (!isSameClientEntry(currentClientPlugins[pluginId], clientEntry)) {
        pluginsChanged = true;
        break;
      }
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

const requireContributionDriver = (driverType: string): WebPluginContributionDriver => {
  const driver = contributionDrivers.find(candidate => candidate.type === driverType);
  if (driver === undefined) {
    throw new Error(`Web plugin contribution driver "${driverType}" is not registered.`);
  }
  return driver;
};

export const ensureAllContributionsLoaded = async (driverType: string): Promise<void> => {
  const driver = requireContributionDriver(driverType);
  const { entries } = await ensureManifestLoaded(false);
  if (entries === null) return;
  const matching = entries.filter(entry => driver.hasContributions(entry));
  await Promise.all(matching.map(settleWebRuntimeEntry));
};

export interface EnsureContributionsOptions {
  readonly registerUnknownFallback?: boolean;
  readonly isSatisfied?: (id: string) => boolean;
  readonly expectedPluginSha256?: Readonly<Record<string, string>>;
}

export const ensureContributionsResolved = async (
  driverType: string,
  ids: readonly string[],
  options?: EnsureContributionsOptions,
): Promise<void> => {
  const driver = requireContributionDriver(driverType);
  const requested = new Set(ids);
  if (requested.size === 0) return;

  const registerUnknownFallback = options?.registerUnknownFallback ?? true;
  const isSatisfied = options?.isSatisfied ?? ((id: string) => driver.findMissingIds([id]).length === 0);
  const expectedPluginSha256 = options?.expectedPluginSha256;
  const manifestMatchesExpectedPluginSha256 = (entries: readonly PluginWebRuntimeEntry[]): boolean => {
    if (expectedPluginSha256 === undefined) return true;
    const shaById = new Map(entries.map(entry => [entry.id, entry.sha256]));
    return Object.entries(expectedPluginSha256).every(([pluginId, sha256]) => shaById.get(pluginId) === sha256);
  };

  const abortedEntries: PluginWebRuntimeEntry[] = [];
  const settleMatching = async (
    entries: readonly PluginWebRuntimeEntry[],
    targetIds: ReadonlySet<string>,
  ): Promise<void> => {
    const matching = entries.filter(entry => driver.declaresAnyId(entry, targetIds));
    await Promise.all(
      matching.map(async entry => {
        if ((await settleWebRuntimeEntry(entry)) === null) {
          abortedEntries.push(entry);
        }
      }),
    );
  };
  const wasAborted = (id: string): boolean => {
    if (abortedEntries.length === 0) return false;
    const single = new Set([id]);
    return abortedEntries.some(entry => driver.declaresAnyId(entry, single));
  };

  let manifest = await ensureManifestLoaded(false);
  if (
    manifest.entries !== null
    && !manifest.refreshed
    && !manifestMatchesExpectedPluginSha256(manifest.entries)
  ) {
    manifest = await ensureManifestLoaded(true);
  }

  if (manifest.entries !== null) {
    await settleMatching(manifest.entries, requested);
  }

  const unresolved = [...requested].filter(id => !isSatisfied(id) && !wasAborted(id));
  if (unresolved.length > 0 && !manifest.refreshed) {
    const fresh = await ensureManifestLoaded(true);
    if (fresh.entries !== null) {
      await settleMatching(fresh.entries, new Set(unresolved));
    }
  }

  if (registerUnknownFallback) {
    for (const id of driver.findMissingIds([...requested])) {
      if (wasAborted(id)) continue;
      driver.registerUnknownDegradedFallback(id);
      recordUnknownFallbackId(driver.type, id);
    }
  }
};

export const setWebPluginEvaluatorForTesting = (evaluator: WebPluginEvaluator): void => {
  activeEvaluator = evaluator;
};

export const resetWebPluginsForTesting = (): void => {
  for (const controller of activeLoadControllers.values()) {
    controller.abort();
  }
  activeLoadControllers.clear();
  unknownFallbackIdsByDriver.clear();
  for (const [pluginId, tracked] of trackedPlugins) {
    if (tracked.status === 'loaded') tracked.abortController.abort();
    removePluginStyles(pluginId);
  }
  trackedPlugins.clear();
  cachedManifest = null;
  inFlightManifestFetch = null;
  inFlightPluginSettles.clear();
  for (const driver of contributionDrivers) {
    driver.resetForTesting();
  }
  resetWebPluginClientStateForTesting();
  activeEvaluator = defaultEvaluateWebPluginModule;
  hostImportPromise = null;
  inFlightSync = null;
  queuedSync = null;
};
