import { api, authFetch, callApi } from '../api/client';
import { i18n } from '../i18n';
import {
  commitWebPluginClientState,
  deleteWebPluginClientEntry,
  getWebPluginClientState,
  recordWebPluginClientDiagnostic,
  resetWebPluginClientStateForTesting,
  retainWebPluginClientEntries,
  setWebPluginClientEntry,
  type WebPluginClientEntryState,
  type WebPluginClientStatus,
} from './client-state';
import type {
  StagedPluginLocaleEntry,
  WebPluginContributionDriver,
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
    readonly signature: string;
    readonly localeUrls: Readonly<Record<string, string>>;
    readonly englishBundle: Readonly<Record<string, unknown>> | null;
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

export const registerWebPluginContributionDriver = (driver: WebPluginContributionDriver): void => {
  if (!contributionDrivers.some(existing => existing.type === driver.type)) {
    contributionDrivers.push(driver);
  }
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
    if (element.getAttribute(PLUGIN_STYLE_ATTR) === pluginId) element.remove();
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
  activeLoadControllers.get(pluginId)?.abort();
  activeLoadControllers.delete(pluginId);
  const tracked = trackedPlugins.get(pluginId);
  if (tracked?.status === 'loaded') tracked.abortController.abort();
  removePluginStyles(pluginId);
  for (const driver of contributionDrivers) driver.clearPlugin(pluginId);
};

const toWebClientDiagnostic = (
  code: 'LOAD_THROW' | 'SETUP_THROW',
  severity: 'error' | 'warning',
  error: unknown,
): PluginDiagnosticItem => {
  const normalized = error instanceof Error ? error : new Error(String(error));
  return {
    side: 'web',
    severity,
    code,
    message: normalized.message,
    ...(normalized.stack !== undefined ? { detail: normalized.stack } : {}),
  };
};

const fetchPluginResponse = async (url: string, label: string, signal: AbortSignal): Promise<Response> => {
  const response = await authFetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch plugin ${label} "${url}" (HTTP ${response.status})`);
  }
  return response;
};

const fetchLocaleData = async (
  url: string,
  language: string,
  signal: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> => {
  const response = await fetchPluginResponse(url, `locale "${language}" from`, signal);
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
) => {
  const englishUrl = localeUrls.en;
  const activeUrl = activeLanguage !== 'en' ? localeUrls[activeLanguage] : undefined;
  const [englishBundle, activeBundle] = await Promise.all([
    englishUrl !== undefined ? fetchLocaleData(englishUrl, 'en', signal) : Promise.resolve(null),
    activeUrl !== undefined ? fetchLocaleData(activeUrl, activeLanguage, signal) : Promise.resolve(null),
  ]);
  const activeFallback = activeBundle ?? englishBundle;
  const entries: StagedPluginLocaleEntry[] = [
    ...(englishBundle !== null ? [{ language: 'en', bundle: englishBundle, overwrite: true }] : []),
    ...(activeLanguage !== 'en' && activeFallback !== null
      ? [{ language: activeLanguage, bundle: activeFallback, overwrite: activeBundle !== null }]
      : []),
  ];
  return {
    entries,
    englishBundle,
    loadedLanguages: new Set(entries.map(item => item.language)),
  };
};

const ensureTrackedPluginLocale = (pluginId: string, language: string): Promise<void> => {
  const tracked = trackedPlugins.get(pluginId);
  if (tracked?.status !== 'loaded' || tracked.loadedLocales.has(language)) return Promise.resolve();
  const existingPending = tracked.pendingLocales.get(language);
  if (existingPending !== undefined) return existingPending;

  const url = tracked.localeUrls[language];
  if (url === undefined) {
    if (tracked.englishBundle !== null) {
      for (const driver of contributionDrivers) {
        driver.handleLanguageChange(pluginId, language, tracked.englishBundle, false);
      }
    }
    tracked.loadedLocales.add(language);
    return Promise.resolve();
  }

  const { signal } = tracked.abortController;
  const task = (async () => {
    try {
      const data = await fetchLocaleData(url, language, signal);
      if (signal.aborted) return;
      for (const driver of contributionDrivers) {
        driver.handleLanguageChange(pluginId, language, data, true);
      }
      tracked.loadedLocales.add(language);
    } catch (error) {
      if (!signal.aborted) {
        recordWebPluginClientDiagnostic(pluginId, toWebClientDiagnostic('LOAD_THROW', 'warning', error));
      }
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

const isLoadableWebEntry = (entry: PluginWebRuntimeEntry): entry is LoadableWebRuntimeEntry =>
  (entry.status === 'compatible' || entry.status === 'warning') && entry.entryUrl !== null;

const runtimeSignature = (entry: LoadableWebRuntimeEntry): string =>
  JSON.stringify([
    entry.sha256,
    entry.entryUrl,
    entry.styleUrls,
    Object.entries(entry.localeUrls).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);

const pruneUnknownFallbackIdsForEntry = (entry: PluginWebRuntimeEntry): void => {
  for (const driver of contributionDrivers) {
    const pending = unknownFallbackIdsByDriver.get(driver.type);
    if (pending === undefined) continue;
    for (const id of [...pending]) {
      if (driver.declaresAnyId(entry, new Set([id]))) pending.delete(id);
    }
    if (pending.size === 0) unknownFallbackIdsByDriver.delete(driver.type);
  }
};

const hasPendingUnknownFallback = (entry: PluginWebRuntimeEntry): boolean =>
  contributionDrivers.some(driver => {
    if (driver.syncPolicy !== 'on-demand') return false;
    const pending = unknownFallbackIdsByDriver.get(driver.type);
    return pending !== undefined && driver.declaresAnyId(entry, pending);
  });

const reconcileRemovedPlugins = (entries: readonly PluginWebRuntimeEntry[]): void => {
  const nextIds = new Set(entries.map(entry => entry.id));
  for (const pluginId of new Set([...trackedPlugins.keys(), ...activeLoadControllers.keys()])) {
    if (nextIds.has(pluginId)) continue;
    clearPluginRuntime(pluginId);
    trackedPlugins.delete(pluginId);
  }
  retainWebPluginClientEntries(nextIds);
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
    if (!Array.isArray(result.data?.plugins)) {
      const syncError = 'Invalid /api/plugins/web-runtime response payload';
      console.error('[plugins] failed to sync web plugins:', syncError);
      commitWebPluginClientState({ syncError });
      return null;
    }
    cachedManifest = result.data.plugins;
    reconcileRemovedPlugins(cachedManifest);
    commitWebPluginClientState({ syncError: null });
    return cachedManifest;
  })().finally(() => {
    if (inFlightManifestFetch === task) inFlightManifestFetch = null;
  });

  inFlightManifestFetch = task;
  return task;
};

const readManifest = (): Promise<readonly PluginWebRuntimeEntry[] | null> =>
  inFlightManifestFetch ?? (cachedManifest !== null ? Promise.resolve(cachedManifest) : fetchWebRuntimeManifest());

const settleWebRuntimeEntryNow = async (
  entry: PluginWebRuntimeEntry,
): Promise<WebPluginClientEntryState | null> => {
  if (cachedManifest !== null && !cachedManifest.some(item => item.id === entry.id)) {
    return null;
  }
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
      setWebPluginClientEntry(clientEntry);
      for (const driver of contributionDrivers) driver.markDegraded(entry.id, entry, entry.diagnostics);
      trackedPlugins.set(entry.id, {
        status: 'incompatible',
        sha256: entry.sha256,
        serverStatus: entry.serverStatus,
        diagnostics: entry.diagnostics,
      });
    }
    return clientEntry;
  }

  const previous = trackedPlugins.get(entry.id);
  const signature = runtimeSignature(entry);
  if (previous?.status === 'loaded' && previous.signature === signature) {
    await ensureTrackedPluginLocale(entry.id, i18n.language);
    const latest = getWebPluginClientState().plugins[entry.id];
    const status: WebPluginClientStatus = latest?.status === 'failed' ? 'failed' : 'loaded';
    return setWebPluginClientEntry({
      pluginId: entry.id,
      sha256: entry.sha256,
      status,
      serverStatus: entry.serverStatus,
      diagnostics: mergePluginDiagnostics(entry.diagnostics, latest?.diagnostics ?? []),
    });
  }

  if (previous?.status === 'loaded') previous.abortController.abort();
  const abortController = new AbortController();
  activeLoadControllers.set(entry.id, abortController);
  let stage: 'load' | 'setup' = 'load';

  try {
    const [stylesheets, localeResult, source, hostImport] = await Promise.all([
      Promise.all(
        entry.styleUrls.map(url =>
          fetchPluginResponse(url, 'stylesheet', abortController.signal).then(res => res.text())),
      ),
      fetchStagedLocales(entry.localeUrls, i18n.language, abortController.signal),
      fetchPluginResponse(entry.entryUrl, 'entry', abortController.signal).then(res => res.text()),
      getHostImport(),
    ]);
    if (abortController.signal.aborted) return null;

    const evaluated = await activeEvaluator(source);
    if (abortController.signal.aborted) return null;

    const pluginModule = instantiatePluginFactory<PluginBaseContext>('web', entry.id, evaluated, hostImport);
    stage = 'setup';
    const ctx: PluginBaseContext & Record<string, unknown> = { pluginId: entry.id };
    const sessions = contributionDrivers.map(driver => {
      const session = driver.createSetupSession(entry.id, entry);
      Object.assign(ctx, session.contextMethods);
      return session;
    });
    await pluginModule.setup(ctx);
    if (abortController.signal.aborted) return null;

    // Publish client entry state before committing contribution overlays so
    // synchronous registry subscribers observe authoritative serverStatus.
    setWebPluginClientEntry({
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'loaded',
      serverStatus: entry.serverStatus,
      diagnostics: entry.diagnostics,
    });
    for (const session of sessions) session.commit(localeResult.entries);
    mountPluginStyles(entry.id, stylesheets);

    trackedPlugins.set(entry.id, {
      status: 'loaded',
      abortController,
      signature,
      localeUrls: { ...entry.localeUrls },
      englishBundle: localeResult.englishBundle,
      loadedLocales: localeResult.loadedLanguages,
      pendingLocales: new Map(),
    });
    return getWebPluginClientState().plugins[entry.id]!;
  } catch (error) {
    if (abortController.signal.aborted) return null;
    clearPluginRuntime(entry.id);

    const diagnostics: readonly PluginDiagnosticItem[] = [
      ...entry.diagnostics,
      toWebClientDiagnostic(stage === 'setup' ? 'SETUP_THROW' : 'LOAD_THROW', 'error', error),
    ];
    const failedEntry = setWebPluginClientEntry({
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'failed',
      serverStatus: entry.serverStatus,
      diagnostics,
    });
    for (const driver of contributionDrivers) driver.markDegraded(entry.id, entry, diagnostics);
    trackedPlugins.set(entry.id, { status: 'failed', sha256: entry.sha256 });
    return failedEntry;
  } finally {
    if (activeLoadControllers.get(entry.id) === abortController) {
      activeLoadControllers.delete(entry.id);
    }
  }
};

const settleWebRuntimeEntry = (
  entry: PluginWebRuntimeEntry,
): Promise<WebPluginClientEntryState | null> => {
  const existing = inFlightPluginSettles.get(entry.id);
  if (existing !== undefined) {
    return existing.then(() => settleWebRuntimeEntry(entry));
  }
  const task = settleWebRuntimeEntryNow(entry).finally(() => {
    if (inFlightPluginSettles.get(entry.id) === task) inFlightPluginSettles.delete(entry.id);
  });
  inFlightPluginSettles.set(entry.id, task);
  return task;
};

const runSyncWebPlugins = async (): Promise<void> => {
  const entries = await fetchWebRuntimeManifest();
  if (entries === null) return;

  await Promise.all(
    entries.map(async entry => {
      const activeDrivers = contributionDrivers.filter(driver => driver.hasContributions(entry));
      const onDemandOnly =
        isLoadableWebEntry(entry)
        && activeDrivers.length > 0
        && activeDrivers.every(driver => driver.syncPolicy === 'on-demand');

      if (!onDemandOnly || inFlightPluginSettles.has(entry.id)) {
        await settleWebRuntimeEntry(entry);
        return;
      }

      const previous = trackedPlugins.get(entry.id);
      if (previous === undefined) {
        if (hasPendingUnknownFallback(entry)) await settleWebRuntimeEntry(entry);
        return;
      }
      if (previous.status === 'incompatible') {
        clearPluginRuntime(entry.id);
        trackedPlugins.delete(entry.id);
        deleteWebPluginClientEntry(entry.id);
        return;
      }
      if (previous.status === 'failed' && previous.sha256 === entry.sha256) return;
      await settleWebRuntimeEntry(entry);
    }),
  );

  retainWebPluginClientEntries(new Set((cachedManifest ?? entries).map(entry => entry.id)));
  commitWebPluginClientState({ synced: true, syncError: null });
};

export const syncWebPlugins = (): Promise<void> => {
  if (inFlightSync === null) {
    const pass = runSyncWebPlugins().finally(() => {
      if (inFlightSync === pass) inFlightSync = null;
    });
    inFlightSync = pass;
    return pass;
  }
  const runNext = () => {
    queuedSync = null;
    return syncWebPlugins();
  };
  queuedSync ??= inFlightSync.then(runNext, runNext);
  return queuedSync;
};

export const ensureWebPluginsSynced = (): Promise<void> =>
  getWebPluginClientState().synced ? Promise.resolve() : (inFlightSync ?? syncWebPlugins());

const requireContributionDriver = (driverType: string): WebPluginContributionDriver => {
  const driver = contributionDrivers.find(candidate => candidate.type === driverType);
  if (driver === undefined) {
    throw new Error(`Web plugin contribution driver "${driverType}" is not registered.`);
  }
  return driver;
};

export const ensureAllContributionsLoaded = async (driverType: string): Promise<void> => {
  const driver = requireContributionDriver(driverType);
  const entries = await readManifest();
  if (entries === null) return;
  await Promise.all(entries.filter(entry => driver.hasContributions(entry)).map(settleWebRuntimeEntry));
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
  const matchesExpectedSha = (entries: readonly PluginWebRuntimeEntry[]): boolean => {
    if (expectedPluginSha256 === undefined) return true;
    const shaById = new Map(entries.map(entry => [entry.id, entry.sha256]));
    return Object.entries(expectedPluginSha256).every(([pluginId, sha256]) => shaById.get(pluginId) === sha256);
  };

  const abortedEntries: PluginWebRuntimeEntry[] = [];
  const settleMatching = async (entries: readonly PluginWebRuntimeEntry[], targetIds: ReadonlySet<string>) => {
    await Promise.all(
      entries.filter(entry => driver.declaresAnyId(entry, targetIds)).map(async entry => {
        if ((await settleWebRuntimeEntry(entry)) === null) abortedEntries.push(entry);
      }),
    );
  };
  const wasAborted = (id: string): boolean =>
    abortedEntries.length > 0 && abortedEntries.some(entry => driver.declaresAnyId(entry, new Set([id])));

  let refreshed = inFlightManifestFetch !== null || cachedManifest === null;
  let entries = await readManifest();
  if (entries !== null && !refreshed && !matchesExpectedSha(entries)) {
    entries = await fetchWebRuntimeManifest();
    refreshed = true;
  }
  if (entries !== null) await settleMatching(entries, requested);

  const unresolved = [...requested].filter(id => !isSatisfied(id) && !wasAborted(id));
  if (unresolved.length > 0 && !refreshed) {
    const fresh = await fetchWebRuntimeManifest();
    if (fresh !== null) await settleMatching(fresh, new Set(unresolved));
  }

  if (registerUnknownFallback) {
    for (const id of driver.findMissingIds([...requested])) {
      if (wasAborted(id)) continue;
      driver.registerUnknownDegradedFallback(id);
      let pending = unknownFallbackIdsByDriver.get(driver.type);
      if (pending === undefined) {
        pending = new Set<string>();
        unknownFallbackIdsByDriver.set(driver.type, pending);
      }
      pending.add(id);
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
  for (const driver of contributionDrivers) driver.resetForTesting();
  resetWebPluginClientStateForTesting();
  activeEvaluator = defaultEvaluateWebPluginModule;
  hostImportPromise = null;
  inFlightSync = null;
  queuedSync = null;
};
