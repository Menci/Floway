import { authFetch } from '../api/auth-fetch';
import { i18n } from '../i18n';
import { upstreamWebRegistry } from '../upstreams';
import {
  getWebPluginClientState,
  markWebPluginsSynced,
  removeWebPluginClientEntry,
  resetWebPluginClientStateForTesting,
  setWebPluginClientEntry,
  useWebPluginClientState,
} from './client-state';
import { createDegradedUpstreamWebRegistration } from './degraded-upstream';
import {
  createHostImport,
  type HostImportFn,
  type PluginDiagnosticItem,
  type PluginWebRuntimeEntry,
  type PluginWebRuntimeResponse,
} from '@floway-dev/gateway-plugins-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';

export { getWebPluginClientState, useWebPluginClientState };

export interface WebPluginContext {
  readonly pluginId: string;
  readonly registerUpstream: (registration: AnyUpstreamWebRegistration) => void;
}

export interface WebPluginModule {
  readonly setup: (ctx: WebPluginContext) => void | Promise<void>;
}

export type WebPluginEvaluator = (source: string, url: string) => Promise<Record<string, unknown>>;

interface TrackedPluginRecord {
  readonly sha256: string;
  readonly status: 'loaded' | 'incompatible' | 'failed';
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
const trackedPlugins = new Map<string, TrackedPluginRecord>();
let languageListenerAttached = false;
let syncQueue: Promise<void> = Promise.resolve();

const removePluginStyles = (pluginId: string): void => {
  if (typeof document === 'undefined') return;
  for (const element of [...document.head.querySelectorAll(`style[${PLUGIN_STYLE_ATTR}]`)]) {
    if (element.getAttribute(PLUGIN_STYLE_ATTR) === pluginId) {
      element.remove();
    }
  }
};

const mountPluginStyles = (pluginId: string, stylesheets: readonly string[]): void => {
  if (typeof document === 'undefined') return;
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

const needsRuntimeLoad = (entry: PluginWebRuntimeEntry): boolean => {
  if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'not-provided') {
    return false;
  }
  if (entry.entryUrl === null) return false;
  const previous = trackedPlugins.get(entry.id);
  if (
    previous?.status === 'loaded'
    && previous.sha256 === entry.sha256
    && previous.entryUrl === entry.entryUrl
    && sameStringArray(previous.styleUrls, entry.styleUrls)
    && sameStringRecord(previous.localeUrls, entry.localeUrls)
  ) {
    return false;
  }
  return true;
};

const loadSingleWebPlugin = async (
  entry: PluginWebRuntimeEntry,
  hostImport: HostImportFn,
): Promise<void> => {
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
    const currentLanguage = i18n.language || 'en';
    await loadLocalesForEntry(entry.localeUrls, kinds, loadedLocales, currentLanguage);

    const entryResponse = await authFetch(entry.entryUrl!);
    if (!entryResponse.ok) {
      throw new Error(`Failed to fetch plugin entry "${entry.entryUrl}" (HTTP ${entryResponse.status})`);
    }
    const source = await entryResponse.text();
    const evaluated = await activeEvaluator(source, entry.entryUrl!);
    const factory = evaluated.default;
    if (typeof factory !== 'function') {
      throw new Error(`Plugin "${entry.id}" web entry must default-export a factory function`);
    }

    const pluginModule = (factory as (host: HostImportFn) => unknown)(hostImport) as Partial<WebPluginModule> | null | undefined;
    if (pluginModule === null || pluginModule === undefined || typeof pluginModule !== 'object' || typeof pluginModule.setup !== 'function') {
      throw new Error(`Plugin "${entry.id}" web factory must return an object with a setup(ctx) method`);
    }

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

    trackedPlugins.set(entry.id, {
      sha256: entry.sha256,
      status: 'loaded',
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      kinds,
      degradedKinds: [],
      loadedLocales,
    });
    setWebPluginClientEntry({
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'loaded',
      diagnostics: entry.diagnostics,
    });
  } catch (error) {
    removePluginStyles(entry.id);
    upstreamWebRegistry.clearPluginOverlay(entry.id);
    if (previous !== undefined) clearDegradedKinds(previous.degradedKinds);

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

    trackedPlugins.set(entry.id, {
      sha256: entry.sha256,
      status: 'failed',
      entryUrl: entry.entryUrl,
      styleUrls: [...entry.styleUrls],
      localeUrls: { ...entry.localeUrls },
      kinds,
      degradedKinds,
      loadedLocales: new Set(),
    });
    setWebPluginClientEntry({
      pluginId: entry.id,
      sha256: entry.sha256,
      status: 'failed',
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

  let payload: PluginWebRuntimeResponse;
  try {
    const parsed: unknown = await response.json();
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { plugins?: unknown }).plugins)) {
      return;
    }
    payload = parsed as PluginWebRuntimeResponse;
  } catch {
    return;
  }

  const nextIds = new Set(payload.plugins.map(entry => entry.id));
  for (const [pluginId, previous] of [...trackedPlugins.entries()]) {
    if (nextIds.has(pluginId)) continue;
    removePluginStyles(pluginId);
    upstreamWebRegistry.clearPluginOverlay(pluginId);
    clearDegradedKinds(previous.degradedKinds);
    trackedPlugins.delete(pluginId);
    removeWebPluginClientEntry(pluginId);
  }

  let hostImport: HostImportFn | null = null;
  if (payload.plugins.some(needsRuntimeLoad)) {
    const { HOST_WEB_MODULES } = await import('./host-shared');
    hostImport = createHostImport(HOST_WEB_MODULES);
  }

  for (const entry of payload.plugins) {
    if (entry.status === 'incompatible' || entry.status === 'disabled' || entry.status === 'not-provided' || entry.entryUrl === null) {
      const previous = trackedPlugins.get(entry.id);
      removePluginStyles(entry.id);
      upstreamWebRegistry.clearPluginOverlay(entry.id);
      if (previous !== undefined) clearDegradedKinds(previous.degradedKinds);
      const degradedKinds = registerDegradedKinds(entry, entry.diagnostics);
      trackedPlugins.set(entry.id, {
        sha256: entry.sha256,
        status: 'incompatible',
        entryUrl: null,
        styleUrls: [],
        localeUrls: {},
        kinds: (entry.contributions.upstreams ?? []).map(upstream => upstream.kind),
        degradedKinds,
        loadedLocales: new Set(),
      });
      setWebPluginClientEntry({
        pluginId: entry.id,
        sha256: entry.sha256,
        status: 'incompatible',
        diagnostics: entry.diagnostics,
      });
      continue;
    }

    if (!needsRuntimeLoad(entry)) {
      const existing = trackedPlugins.get(entry.id);
      if (existing !== undefined) {
        const currentLanguage = i18n.language || 'en';
        await loadLocalesForEntry(existing.localeUrls, existing.kinds, existing.loadedLocales, currentLanguage).catch(() => {});
      }
      continue;
    }

    await loadSingleWebPlugin(entry, hostImport!);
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

export const ensureDegradedFallbackForKind = (kind: string, displayName?: string): void => {
  if (kind.length === 0 || upstreamWebRegistry.has(kind)) return;
  upstreamWebRegistry.setDegradedFallback(
    createDegradedUpstreamWebRegistration(kind, displayName ?? kind, []),
  );
};

export const setWebPluginEvaluatorForTesting = (evaluator: WebPluginEvaluator | null): void => {
  activeEvaluator = evaluator ?? defaultEvaluateWebPluginModule;
};

export const resetWebPluginsForTesting = (): void => {
  for (const pluginId of [...trackedPlugins.keys()]) {
    removePluginStyles(pluginId);
  }
  trackedPlugins.clear();
  upstreamWebRegistry.clearAllPluginStateForTesting();
  resetWebPluginClientStateForTesting();
  activeEvaluator = defaultEvaluateWebPluginModule;
  syncQueue = Promise.resolve();
};
