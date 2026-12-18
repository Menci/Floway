import { authFetch } from '../api/auth-fetch';
import { i18n } from '../i18n';
import {
  areDiagnosticsEqual,
  commitWebPluginClientState,
  getWebPluginClientState,
  mergePluginDiagnostics,
  recordWebPluginClientDiagnostic,
  resetWebPluginClientStateForTesting,
  type WebPluginClientEntryState,
  type WebPluginClientStatus,
} from './client-state';
import type {
  StagedPluginLocaleEntry,
  StagedPluginLocales,
  WebPluginContributionDriver,
} from './contribution-driver';
import { upstreamContributionDriver } from './upstream-driver';
import {
  createHostImport,
  instantiatePluginFactory,
  type HostImportFn,
  type PluginBaseContext,
  type PluginDiagnosticItem,
  type PluginServerStatus,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import { errorMessage, errorMessageFromPayload, isAbortError } from '@floway-dev/web-lib';

type WebPluginEvaluator = (source: string) => Promise<Record<string, unknown>>;
type LoadableWebRuntimeEntry = PluginWebRuntimeEntry & { readonly entryUrl: string };

interface TrackedPluginRecord {
  readonly generation: number;
  readonly abortController: AbortController;
  readonly sha256: string;
  readonly status: WebPluginClientStatus;
  readonly serverStatus: PluginServerStatus;
  readonly entryUrl: string | null;
  readonly styleUrls: readonly string[];
  readonly localeUrls: Readonly<Record<string, string>>;
  readonly englishLocaleData: Readonly<Record<string, unknown>> | null;
  readonly loadedLocales: Set<string>;
  readonly pendingLocales: Map<string, Promise<void>>;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

const PLUGIN_STYLE_ATTR = 'data-floway-plugin';

const contributionDrivers: readonly WebPluginContributionDriver<any>[] = [
  upstreamContributionDriver,
];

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
let generationCounter = 0;
let languageListenerAttached = false;
let inFlightSync: Promise<void> | null = null;
let queuedSync: Promise<void> | null = null;

const getHostImport = (): Promise<HostImportFn> => {
  hostImportPromise ??= import('./host-modules')
    .then(({ HOST_WEB_MODULES }) => createHostImport(HOST_WEB_MODULES))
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
  trackedPlugins.get(pluginId)?.abortController.abort();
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
  readonly staged: StagedPluginLocales;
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
    staged: { entries, englishBundle },
    loadedLanguages,
  };
};

const ensureTrackedPluginLocale = (pluginId: string, language: string): Promise<void> => {
  const tracked = trackedPlugins.get(pluginId);
  if (tracked?.status !== 'loaded') return Promise.resolve();
  if (tracked.loadedLocales.has(language)) return Promise.resolve();

  const existingPending = tracked.pendingLocales.get(language);
  if (existingPending !== undefined) return existingPending;

  const { generation, abortController } = tracked;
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
      if (abortController.signal.aborted || trackedPlugins.get(pluginId)?.generation !== generation) {
        return;
      }
      for (const driver of contributionDrivers) {
        driver.handleLanguageChange(pluginId, language, data, true);
      }
      tracked.loadedLocales.add(language);
    } catch (error) {
      if (
        isAbortError(error)
        || abortController.signal.aborted
        || trackedPlugins.get(pluginId)?.generation !== generation
      ) {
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
  trackedPlugins.get(entry.id)?.abortController.abort();

  const generation = ++generationCounter;
  const abortController = new AbortController();
  const hasLocaleUrls = Object.keys(entry.localeUrls).length > 0;
  let stage: 'load' | 'setup' = 'load';

  try {
    const [stylesheets, localeResult, source, hostImport] = await Promise.all([
      fetchStylesheets(entry.styleUrls, abortController.signal),
      hasLocaleUrls
        ? fetchStagedLocales(entry.localeUrls, i18n.language, abortController.signal)
        : Promise.resolve({
            staged: { entries: [], englishBundle: null } satisfies StagedPluginLocales,
            loadedLanguages: new Set<string>(),
          }),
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
    const stagedByDriver = new Map<WebPluginContributionDriver<any>, unknown>();
    const ctx: Record<string, unknown> = { pluginId: entry.id };
    for (const driver of contributionDrivers) {
      const { contextMethods, staged } = driver.createSetupContext(entry.id, entry);
      Object.assign(ctx, contextMethods);
      stagedByDriver.set(driver, staged);
    }
    await pluginModule.setup(ctx as unknown as PluginBaseContext);

    // Commit contribution overlays before mounting stylesheets so a rejected
    // registration never leaves orphan <style> elements in document.head.
    for (const driver of contributionDrivers) {
      driver.commitPlugin(entry.id, entry, stagedByDriver.get(driver), localeResult.staged);
    }
    mountPluginStyles(entry.id, stylesheets);

    trackedPlugins.set(entry.id, {
      generation,
      abortController,
      sha256: entry.sha256,
      status: 'loaded',
      serverStatus: entry.serverStatus,
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      englishLocaleData: localeResult.staged.englishBundle,
      loadedLocales: localeResult.loadedLanguages,
      pendingLocales: new Map(),
      diagnostics: entry.diagnostics,
    });

    return {
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'loaded',
      serverStatus: entry.serverStatus,
      diagnostics: entry.diagnostics,
    };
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
    for (const driver of contributionDrivers) {
      driver.markDegraded(entry.id, entry, combinedDiagnostics);
    }

    trackedPlugins.set(entry.id, {
      generation: ++generationCounter,
      abortController: new AbortController(),
      sha256: entry.sha256,
      status: 'failed',
      serverStatus: entry.serverStatus,
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      englishLocaleData: null,
      loadedLocales: new Set(),
      pendingLocales: new Map(),
      diagnostics: combinedDiagnostics,
    });

    return {
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'failed',
      serverStatus: entry.serverStatus,
      diagnostics: combinedDiagnostics,
    };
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
  && areDiagnosticsEqual(left.diagnostics, right.diagnostics);

const readHttpErrorMessage = async (response: Response): Promise<string> => {
  let message = `HTTP ${response.status}`;
  try {
    const extracted = errorMessageFromPayload(await response.json());
    if (extracted !== null && extracted.length > 0) message = extracted;
  } catch {
    // Non-JSON error body; keep HTTP status summary.
  }
  return message;
};

const runSyncWebPlugins = async (): Promise<void> => {
  ensureLanguageListener();

  let response: Response;
  try {
    response = await authFetch('/api/plugins/web-runtime');
  } catch (error) {
    commitWebPluginClientState({ syncError: errorMessage(error) });
    return;
  }

  if (!response.ok) {
    commitWebPluginClientState({ syncError: await readHttpErrorMessage(response) });
    return;
  }

  let payload: PluginWebRuntimeResponse;
  try {
    const parsed: unknown = await response.json();
    if (
      parsed === null
      || typeof parsed !== 'object'
      || !Array.isArray((parsed as { plugins?: unknown }).plugins)
    ) {
      commitWebPluginClientState({ syncError: 'Invalid /api/plugins/web-runtime response payload' });
      return;
    }
    payload = parsed as PluginWebRuntimeResponse;
  } catch (error) {
    commitWebPluginClientState({ syncError: errorMessage(error) });
    return;
  }

  const previousClientPlugins = getWebPluginClientState().plugins;
  const nextIds = new Set(payload.plugins.map(entry => entry.id));
  let pluginsChanged = false;

  for (const pluginId of [...trackedPlugins.keys()]) {
    if (nextIds.has(pluginId)) continue;
    clearPluginRuntime(pluginId);
    trackedPlugins.delete(pluginId);
    if (Object.hasOwn(previousClientPlugins, pluginId)) pluginsChanged = true;
  }

  // Also clear any orphaned client-state entries (e.g. recorded before sync).
  for (const pluginId of Object.keys(previousClientPlugins)) {
    if (!nextIds.has(pluginId)) {
      pluginsChanged = true;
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
        && areDiagnosticsEqual(previous.diagnostics, entry.diagnostics);

      if (!unchangedIncompatible) {
        clearPluginRuntime(entry.id);
        for (const driver of contributionDrivers) {
          driver.markDegraded(entry.id, entry, entry.diagnostics);
        }
        trackedPlugins.set(entry.id, {
          generation: ++generationCounter,
          abortController: new AbortController(),
          sha256: entry.sha256,
          status: 'incompatible',
          serverStatus: entry.serverStatus,
          entryUrl: null,
          styleUrls: [],
          localeUrls: {},
          englishLocaleData: null,
          loadedLocales: new Set(),
          pendingLocales: new Map(),
          diagnostics: entry.diagnostics,
        });
      } else {
        for (const driver of contributionDrivers) {
          driver.syncMetadata(entry.id, entry);
        }
      }

      const clientEntry: WebPluginClientEntryState = {
        pluginId: entry.id,
        sha256: entry.sha256,
        status: 'incompatible',
        serverStatus: entry.serverStatus,
        diagnostics: entry.diagnostics,
      };
      nextClientPlugins[entry.id] = clientEntry;
      if (!isSameClientEntry(previousClientPlugins[entry.id], clientEntry)) {
        pluginsChanged = true;
      }
      continue;
    }

    if (!needsRuntimeLoad(entry)) {
      const existingTracked = trackedPlugins.get(entry.id)!;
      for (const driver of contributionDrivers) {
        driver.syncMetadata(entry.id, entry);
      }
      await ensureTrackedPluginLocale(entry.id, i18n.language);

      const latestClientEntry = getWebPluginClientState().plugins[entry.id];
      const mergedDiagnostics = mergePluginDiagnostics(
        entry.diagnostics,
        latestClientEntry?.diagnostics ?? [],
      );
      const preservedStatus: WebPluginClientStatus =
        latestClientEntry?.status === 'failed' ? 'failed' : existingTracked.status;

      trackedPlugins.set(entry.id, {
        ...existingTracked,
        serverStatus: entry.serverStatus,
        diagnostics: mergedDiagnostics,
      });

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

const ensureContributionsResolved = async (
  driverType: string,
  ids: readonly string[],
): Promise<void> => {
  const driver = contributionDrivers.find(candidate => candidate.type === driverType);
  if (driver === undefined) return;

  const missing = driver.findMissingIds(ids);
  if (missing.length === 0) return;

  await (inFlightSync ?? syncWebPlugins());

  for (const id of driver.findMissingIds(missing)) {
    driver.registerUnknownDegradedFallback(id);
  }
};

export const ensureUpstreamKindsResolved = (kinds: readonly string[]): Promise<void> =>
  ensureContributionsResolved('upstreams', kinds);

export const setWebPluginEvaluatorForTesting = (evaluator: WebPluginEvaluator): void => {
  activeEvaluator = evaluator;
};

export const resetWebPluginsForTesting = (): void => {
  for (const [pluginId, tracked] of trackedPlugins) {
    tracked.abortController.abort();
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
