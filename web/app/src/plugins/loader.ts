import { authFetch } from '../api/auth-fetch';
import { i18n } from '../i18n';
import { upstreamWebRegistry } from '../upstreams';
import {
  getWebPluginClientState,
  markWebPluginsSynced,
  removeWebPluginClientEntry,
  resetWebPluginClientStateForTesting,
  setWebPluginClientEntry,
  type WebPluginClientStatus,
} from './client-state';
import { createDegradedUpstreamWebRegistration } from './degraded-upstream';
import {
  createHostImport,
  instantiatePluginFactory,
  type HostImportFn,
  type PluginContext,
  type PluginDiagnosticItem,
  type PluginModule,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';

export type WebPluginContext = PluginContext<AnyUpstreamWebRegistration>;
export type WebPluginModule = PluginModule<AnyUpstreamWebRegistration>;
export type WebPluginEvaluator = (source: string) => Promise<Record<string, unknown>>;

type LoadableWebRuntimeEntry = PluginWebRuntimeEntry & { readonly entryUrl: string };

interface TrackedPluginRecord {
  readonly sha256: string;
  readonly status: WebPluginClientStatus;
  readonly entryUrl: string | null;
  readonly styleUrls: readonly string[];
  readonly localeUrls: Readonly<Record<string, string>>;
  readonly kinds: readonly string[];
  readonly degradedKinds: readonly string[];
  readonly loadedLocales: Set<string>;
}

const PLUGIN_STYLE_ATTR = 'data-floway-plugin';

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
let syncQueue: Promise<void> = Promise.resolve();

const getHostImport = (): Promise<HostImportFn> => {
  hostImportPromise ??= import('./host-modules').then(({ HOST_WEB_MODULES }) => createHostImport(HOST_WEB_MODULES));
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

const clearDegradedKinds = (kinds: readonly string[]): void => {
  for (const kind of kinds) {
    upstreamWebRegistry.clearDegradedFallback(kind);
  }
};

const clearPluginRuntime = (pluginId: string): void => {
  removePluginStyles(pluginId);
  upstreamWebRegistry.clearPluginOverlay(pluginId);
  const previous = trackedPlugins.get(pluginId);
  if (previous !== undefined) clearDegradedKinds(previous.degradedKinds);
};

const registerDegradedKinds = (
  entry: PluginWebRuntimeEntry,
  diagnostics: readonly PluginDiagnosticItem[],
): string[] => {
  const degradedKinds: string[] = [];
  for (const upstream of entry.contributions.upstreams ?? []) {
    if (!upstreamWebRegistry.isBuiltin(upstream.kind)) {
      upstreamWebRegistry.setDegradedFallback(
        createDegradedUpstreamWebRegistration(upstream.kind, upstream.displayName, diagnostics),
      );
      degradedKinds.push(upstream.kind);
    }
  }
  return degradedKinds;
};

const recordTrackedPlugin = (
  entry: PluginWebRuntimeEntry,
  state: {
    readonly status: WebPluginClientStatus;
    readonly entryUrl: string | null;
    readonly styleUrls: readonly string[];
    readonly localeUrls: Readonly<Record<string, string>>;
    readonly degradedKinds: readonly string[];
    readonly loadedLocales: Set<string>;
    readonly diagnostics: readonly PluginDiagnosticItem[];
  },
): void => {
  trackedPlugins.set(entry.id, {
    sha256: entry.sha256,
    status: state.status,
    entryUrl: state.entryUrl,
    styleUrls: state.styleUrls,
    localeUrls: state.localeUrls,
    kinds: (entry.contributions.upstreams ?? []).map(upstream => upstream.kind),
    degradedKinds: state.degradedKinds,
    loadedLocales: state.loadedLocales,
  });
  setWebPluginClientEntry({
    pluginId: entry.id,
    status: state.status,
    diagnostics: state.diagnostics,
  });
};

const fetchLocaleData = async (url: string, language: string): Promise<Record<string, unknown>> => {
  const response = await authFetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch plugin locale "${language}" from "${url}" (HTTP ${response.status})`);
  }
  const parsed: unknown = await response.json();
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Plugin locale "${language}" from "${url}" must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
};

const applyLocaleBundle = (
  language: string,
  kinds: readonly string[],
  data: Record<string, unknown>,
  overwrite: boolean,
): void => {
  for (const kind of kinds) {
    i18n.addResourceBundle(language, 'translation', { upstreamVendors: { [kind]: data } }, true, overwrite);
  }
};

const loadLocalesForEntry = async (
  localeUrls: Readonly<Record<string, string>>,
  kinds: readonly string[],
  loadedLocales: Set<string>,
  activeLanguage: string,
): Promise<void> => {
  if (kinds.length === 0) return;

  let englishData: Record<string, unknown> | null = null;
  const englishUrl = localeUrls.en;
  if (englishUrl !== undefined && !loadedLocales.has('en')) {
    englishData = await fetchLocaleData(englishUrl, 'en');
    applyLocaleBundle('en', kinds, englishData, true);
    loadedLocales.add('en');
  }

  if (activeLanguage !== 'en' && !loadedLocales.has(activeLanguage)) {
    const activeUrl = localeUrls[activeLanguage];
    if (activeUrl !== undefined) {
      const activeData = await fetchLocaleData(activeUrl, activeLanguage);
      applyLocaleBundle(activeLanguage, kinds, activeData, true);
      loadedLocales.add(activeLanguage);
    } else if (englishUrl !== undefined) {
      const fallbackData = englishData ?? await fetchLocaleData(englishUrl, 'en');
      applyLocaleBundle(activeLanguage, kinds, fallbackData, false);
      loadedLocales.add(activeLanguage);
    }
  }
};

const ensureLanguageListener = (): void => {
  if (languageListenerAttached) return;
  languageListenerAttached = true;
  i18n.on('languageChanged', nextLanguage => {
    for (const tracked of trackedPlugins.values()) {
      if (tracked.status !== 'loaded') continue;
      if (tracked.loadedLocales.has(nextLanguage)) continue;
      void loadLocalesForEntry(tracked.localeUrls, tracked.kinds, tracked.loadedLocales, nextLanguage).catch(() => {});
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

const loadSingleWebPlugin = async (entry: LoadableWebRuntimeEntry): Promise<void> => {
  const previous = trackedPlugins.get(entry.id);
  const kinds = (entry.contributions.upstreams ?? []).map(upstream => upstream.kind);
  let stage: 'load' | 'setup' = 'load';

  try {
    const stylesheets: string[] = [];
    for (const styleUrl of entry.styleUrls) {
      const response = await authFetch(styleUrl);
      if (!response.ok) {
        throw new Error(`Failed to fetch plugin stylesheet "${styleUrl}" (HTTP ${response.status})`);
      }
      stylesheets.push(await response.text());
    }

    const loadedLocales = new Set<string>();
    await loadLocalesForEntry(entry.localeUrls, kinds, loadedLocales, i18n.language);

    const entryResponse = await authFetch(entry.entryUrl);
    if (!entryResponse.ok) {
      throw new Error(`Failed to fetch plugin entry "${entry.entryUrl}" (HTTP ${entryResponse.status})`);
    }
    const source = await entryResponse.text();
    const evaluated = await activeEvaluator(source);
    const pluginModule: WebPluginModule = instantiatePluginFactory<AnyUpstreamWebRegistration>(
      'web',
      entry.id,
      evaluated,
      await getHostImport(),
    );

    stage = 'setup';
    const staged: AnyUpstreamWebRegistration[] = [];
    const ctx: WebPluginContext = {
      pluginId: entry.id,
      registerUpstream: registration => {
        staged.push(registration);
      },
    };
    await pluginModule.setup(ctx);

    if (previous !== undefined) clearDegradedKinds(previous.degradedKinds);
    for (const registration of staged) {
      upstreamWebRegistry.clearDegradedFallback(registration.kind);
    }

    mountPluginStyles(entry.id, stylesheets);
    upstreamWebRegistry.setPluginOverlay(entry.id, staged);

    recordTrackedPlugin(entry, {
      status: 'loaded',
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      degradedKinds: [],
      loadedLocales,
      diagnostics: entry.diagnostics,
    });
  } catch (error) {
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
    const degradedKinds = registerDegradedKinds(entry, combinedDiagnostics);

    recordTrackedPlugin(entry, {
      status: 'failed',
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      degradedKinds,
      loadedLocales: new Set(),
      diagnostics: combinedDiagnostics,
    });
  }
};

const runSyncWebPlugins = async (): Promise<void> => {
  ensureLanguageListener();

  let response: Response;
  try {
    response = await authFetch('/api/plugins/web-runtime');
  } catch {
    return;
  }

  if (!response.ok) return;

  const payload = (await response.json()) as PluginWebRuntimeResponse;

  const nextIds = new Set(payload.plugins.map(entry => entry.id));
  for (const pluginId of [...trackedPlugins.keys()]) {
    if (nextIds.has(pluginId)) continue;
    clearPluginRuntime(pluginId);
    trackedPlugins.delete(pluginId);
    removeWebPluginClientEntry(pluginId);
  }

  for (const entry of payload.plugins) {
    if (!isLoadableWebEntry(entry)) {
      clearPluginRuntime(entry.id);
      const degradedKinds = registerDegradedKinds(entry, entry.diagnostics);
      recordTrackedPlugin(entry, {
        status: 'incompatible',
        entryUrl: null,
        styleUrls: [],
        localeUrls: {},
        degradedKinds,
        loadedLocales: new Set(),
        diagnostics: entry.diagnostics,
      });
      continue;
    }

    if (!needsRuntimeLoad(entry)) {
      const existing = trackedPlugins.get(entry.id)!;
      await loadLocalesForEntry(existing.localeUrls, existing.kinds, existing.loadedLocales, i18n.language).catch(() => {});
      continue;
    }

    await loadSingleWebPlugin(entry);
  }

  markWebPluginsSynced();
};

export const syncWebPlugins = (): Promise<void> => {
  const next = syncQueue.then(runSyncWebPlugins, runSyncWebPlugins);
  syncQueue = next.catch(() => {});
  return next;
};

export const ensureWebPluginsSynced = (): Promise<void> => {
  if (getWebPluginClientState().synced) return Promise.resolve();
  return syncWebPlugins();
};

export const ensureUpstreamKindsResolved = async (kinds: readonly string[]): Promise<void> => {
  const missing = kinds.filter(kind => !upstreamWebRegistry.has(kind));
  if (missing.length === 0) return;
  await ensureWebPluginsSynced();
  for (const kind of missing) {
    if (!upstreamWebRegistry.has(kind)) {
      upstreamWebRegistry.setDegradedFallback(createDegradedUpstreamWebRegistration(kind, kind, []));
    }
  }
};

export const setWebPluginEvaluatorForTesting = (evaluator: WebPluginEvaluator): void => {
  activeEvaluator = evaluator;
};

export const resetWebPluginsForTesting = (): void => {
  for (const pluginId of trackedPlugins.keys()) {
    removePluginStyles(pluginId);
  }
  trackedPlugins.clear();
  upstreamWebRegistry.clearAllPluginStateForTesting();
  resetWebPluginClientStateForTesting();
  activeEvaluator = defaultEvaluateWebPluginModule;
  syncQueue = Promise.resolve();
};
