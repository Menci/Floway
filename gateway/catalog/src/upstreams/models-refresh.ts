import { isModelsCacheDue, MODEL_CATALOG_REVISION, storedModelErrorMessage } from './models-cache-contract.ts';
import { createPerRequestFetcher, createValidatedPerRequestFetcher, InvalidProxyConfigurationError } from '@floway-dev/gateway-dial';
import type { WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import {
  getRepo,
  type Repo,
  type StoredUpstreamRecord,
  type UpstreamModelEntry,
} from '@floway-dev/gateway-repo';
import type { Fetcher } from '@floway-dev/http';
import type { BackgroundScheduler } from '@floway-dev/platform';
import {
  createUpstreamRuntimeRepo,
  upstreamRegistry,
  upstreamRequiresNetworkForModels,
  UpstreamModelsUnavailableError,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export { upstreamRequiresNetworkForModels };

export const withModelsRefreshPluginLease = async <T>(
  record: Pick<UpstreamRecord, 'kind' | 'config'>,
  withPluginLease: WithPluginLease | undefined,
  fn: () => Promise<T>,
): Promise<T> => {
  if (withPluginLease === undefined) return await fn();
  const loadedReg = upstreamRegistry.find(record.kind);
  if (loadedReg !== undefined) {
    const extra = loadedReg.modelRefreshPluginRequirements?.(record);
    return await withPluginLease(
      extra !== undefined ? { ...extra, upstreams: [record.kind] } : { upstreams: [record.kind] },
      fn,
    );
  }
  return await withPluginLease({ upstreams: [record.kind] }, async () => {
    const extra = upstreamRegistry.find(record.kind)?.modelRefreshPluginRequirements?.(record);
    if (extra === undefined) return await fn();
    return await withPluginLease(extra, fn);
  });
};

const MODELS_REFRESH_BACKOFF_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;

const modelsRefreshRetryAt = (error: { at: number; failureCount: number }): number =>
  error.at + MODELS_REFRESH_BACKOFF_DELAYS_MS[Math.min(error.failureCount - 1, MODELS_REFRESH_BACKOFF_DELAYS_MS.length - 1)];

export interface DueModelsRefreshCandidate {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly version: number;
}

const isRowDueForModelsRefresh = (
  row: Awaited<ReturnType<Repo['upstreams']['listEnabledModelsCacheRows']>>[number],
  nowMs: number,
): boolean => {
  if (upstreamRegistry.find(row.kind) === undefined) return false;
  if (row.modelsCache.lastError !== null && modelsRefreshRetryAt(row.modelsCache.lastError) > nowMs) return false;
  return isModelsCacheDue(row.modelsCache, nowMs, upstreamRequiresNetworkForModels(row));
};

const groupRowsByKind = <T extends { readonly kind: UpstreamKind }>(
  rows: readonly T[],
): Map<UpstreamKind, T[]> => {
  const byKind = new Map<UpstreamKind, T[]>();
  for (const row of rows) {
    let bucket = byKind.get(row.kind);
    if (bucket === undefined) {
      bucket = [];
      byKind.set(row.kind, bucket);
    }
    bucket.push(row);
  }
  return byKind;
};

export const listDueModelsRefresh = async (
  repo: Pick<Repo, 'upstreams'>,
  nowMs = Date.now(),
  withPluginLease?: WithPluginLease,
): Promise<DueModelsRefreshCandidate[]> => {
  const rows = await repo.upstreams.listEnabledModelsCacheRows();
  const due: DueModelsRefreshCandidate[] = [];
  if (withPluginLease === undefined) {
    for (const row of rows) {
      if (!isRowDueForModelsRefresh(row, nowMs)) continue;
      due.push({ id: row.id, kind: row.kind, version: row.version });
    }
    return due;
  }

  for (const [kind, kindRows] of groupRowsByKind(rows)) {
    await withPluginLease({ upstreams: [kind] }, async () => {
      for (const row of kindRows) {
        if (!isRowDueForModelsRefresh(row, nowMs)) continue;
        due.push({ id: row.id, kind: row.kind, version: row.version });
      }
    });
  }
  return due;
};

export type ModelsRefreshResult =
  | { readonly kind: 'discovered'; readonly entries: UpstreamModelEntry[]; readonly publication: 'published'; readonly version: number }
  | { readonly kind: 'discovered'; readonly entries: UpstreamModelEntry[]; readonly publication: 'lost-race' }
  | { readonly kind: 'backoff' | 'not-due' | 'superseded' };

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);
const credentialHeaders = ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key'] as const;
const credentialQueryWords = new Set(['key', 'token', 'secret', 'password', 'credential', 'auth', 'sig', 'signature']);
const isCredentialQueryParam = (name: string): boolean => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[-_]/);
  return words.some(word => credentialQueryWords.has(word))
    || /^(?:x?api|access|refresh|client|auth)(?:key|token|secret|password|credential|sig|signature)$/i.test(name);
};

const withRedactedCredentialEcho = async <T>(fetcher: Fetcher, discover: (fetcher: Fetcher) => Promise<T>): Promise<T> => {
  const credentials = new Set<string>();
  const redact = (text: string): string => {
    const variants = [...credentials].flatMap(credential => [
      credential,
      JSON.stringify(credential).slice(1, -1),
      encodeURIComponent(credential),
      new URLSearchParams({ v: credential }).toString().slice(2),
    ]);
    return [...new Set(variants)].sort((a, b) => b.length - a.length)
      .reduce((result, credential) => result.replaceAll(credential, '[REDACTED]'), text);
  };
  const trackingFetcher: Fetcher = async (url, init) => {
    const requestUrl = new URL(url, 'https://execution.floway');
    for (const encoded of [requestUrl.username, requestUrl.password]) {
      if (encoded === '') continue;
      credentials.add(encoded);
      credentials.add(new URLSearchParams(`value=${encoded}`).get('value')!);
    }
    for (const field of requestUrl.search.slice(1).split('&')) {
      if (field === '') continue;
      const [name, value] = [...new URLSearchParams(field)][0]!;
      if (!isCredentialQueryParam(name) || value === '') continue;
      credentials.add(value);
      const equals = field.indexOf('=');
      if (equals >= 0) credentials.add(field.slice(equals + 1));
    }
    const headers = new Headers(init.headers);
    for (const name of credentialHeaders) {
      const value = headers.get(name);
      if (!value) continue;
      credentials.add(value);
      if (name === 'authorization') {
        const token = /^\S+\s+(.+)$/.exec(value)?.[1];
        if (token) credentials.add(token);
      }
    }
    if (typeof init.body === 'string') {
      const contentType = headers.get('content-type');
      const refreshToken = contentType?.startsWith('application/json') && init.body.includes('"refresh_token"')
        ? (JSON.parse(init.body) as { refresh_token?: unknown }).refresh_token
        : contentType?.startsWith('application/x-www-form-urlencoded')
          ? new URLSearchParams(init.body).get('refresh_token')
          : null;
      if (typeof refreshToken === 'string' && refreshToken !== '') credentials.add(refreshToken);
    }
    const response = await fetcher(url, init);
    if (response.ok || credentials.size === 0) return response;
    const rawBody = response.body === null ? null : await response.text();
    let body: string | null = null;
    if (rawBody !== null) {
      try {
        body = redact(JSON.stringify(JSON.parse(rawBody)));
      } catch {
        body = redact(rawBody);
      }
    }
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers([...response.headers].map(([name, value]): [string, string] => [name, redact(value)])),
    });
  };
  try {
    return await discover(trackingFetcher);
  } catch (error) {
    if (error instanceof Error && credentials.size > 0) {
      error.message = redact(error.message);
      if (error.stack !== undefined) error.stack = redact(error.stack);
      if (error instanceof UpstreamModelsUnavailableError && error.cause instanceof Error) {
        error.cause.message = redact(error.cause.message);
        if (error.cause.stack !== undefined) error.cause.stack = redact(error.cause.stack);
      }
    }
    throw error;
  }
};

export const modelsRefreshErrorMessage = (error: unknown): string => {
  if (error instanceof UpstreamModelsUnavailableError) {
    if (error.displayResponse !== null) {
      const body = error.displayResponse.body.trim();
      const summary = body === '' ? `HTTP ${error.displayResponse.status}` : `HTTP ${error.displayResponse.status}: ${body}`;
      const headers = error.displayResponse.headers.map(([name, value]) => `${name}: ${value}`).join('\n');
      return headers === '' ? summary : `${summary}\n\n${headers}`;
    }
    if (error.cause !== undefined) return errorMessage(error.cause);
  }
  return errorMessage(error);
};

export const isModelsRefreshConfigurationError = (error: unknown): error is InvalidProxyConfigurationError =>
  error instanceof InvalidProxyConfigurationError;

const tagModelEntries = (
  catalogMode: UpstreamCatalogMode,
  manualModels: readonly UpstreamModelConfig[],
  models: readonly UpstreamModel[],
): UpstreamModelEntry[] => {
  if (catalogMode === 'local-manual') return models.map(model => ({ source: 'manual', model }));
  if (catalogMode === 'remote') return models.map(model => ({ source: 'auto', model }));
  const manualUpstreamIds = new Set(manualModels.map(model => model.upstreamModelId));
  return models.map(model => ({
    source: manualUpstreamIds.has(model.upstreamModelId) ? 'manual' : 'auto',
    model,
  }));
};

const localOnlyModelsFetcher: Fetcher = () =>
  Promise.reject(new Error('Unexpected network fetch while refreshing a local-only upstream catalog'));

export interface RefreshModelsOptions {
  readonly signal?: AbortSignal;
}

const runSavedRefresh = async (input: {
  readonly upstreamId: string;
  readonly version: number;
  readonly mode: 'automatic' | 'explicit';
  readonly runtimeLocation: string | null;
  readonly signal?: AbortSignal;
}): Promise<ModelsRefreshResult> => {
  const repo = getRepo();
  const record = await repo.upstreams.getById(input.upstreamId);
  if (record === null || record.version !== input.version) return { kind: 'superseded' };
  const registration = input.mode === 'automatic'
    ? upstreamRegistry.find(record.kind)
    : upstreamRegistry.get(record.kind);
  if (registration === undefined) return { kind: 'not-due' };

  const requiresNetwork = upstreamRequiresNetworkForModels(record);
  const now = Date.now();
  if (input.mode === 'automatic' && !isModelsCacheDue(record.modelsCache, now, requiresNetwork)) {
    return { kind: 'not-due' };
  }
  if (input.mode === 'automatic' && record.modelsCache.lastError && modelsRefreshRetryAt(record.modelsCache.lastError) > now) {
    return { kind: 'backoff' };
  }

  const manualModels = registration.catalogMode !== 'remote'
    ? await repo.upstreamModels.listManualModels(record.id)
    : [];

  let models: UpstreamModel[];
  try {
    const fetcher = requiresNetwork
      ? (await (input.mode === 'explicit' ? createValidatedPerRequestFetcher : createPerRequestFetcher)(
          input.runtimeLocation,
          [record],
        ))(record.id)
      : localOnlyModelsFetcher;
    const runtimeRepo = createUpstreamRuntimeRepo(repo);
    models = await withRedactedCredentialEcho(fetcher, async trackedFetcher =>
      [...await registration.getModels(record, {
        fetcher: trackedFetcher,
        repo: runtimeRepo,
        manualModels,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      })]);
  } catch (error) {
    if (input.mode === 'explicit' && isModelsRefreshConfigurationError(error)) throw error;
    try {
      await repo.upstreams.recordModelsRefreshFailure({
        id: record.id,
        version: input.version,
        error: { message: storedModelErrorMessage(modelsRefreshErrorMessage(error)), at: Date.now() },
      });
    } catch (recordError) {
      throw new AggregateError([error, recordError], modelsRefreshErrorMessage(error));
    }
    throw error;
  }

  const entries = tagModelEntries(registration.catalogMode, manualModels, models);
  const publishedVersion = await repo.upstreams.publishModelsRefresh({
    id: record.id,
    version: input.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: entries,
  });
  return publishedVersion === null
    ? { kind: 'discovered', entries, publication: 'lost-race' }
    : { kind: 'discovered', entries, publication: 'published', version: publishedVersion };
};

export const refreshModels = (
  target: { readonly upstreamId: string; readonly version: number },
  runtimeLocation: string | null,
  options?: RefreshModelsOptions,
): Promise<ModelsRefreshResult> =>
  runSavedRefresh({
    ...target,
    mode: 'automatic',
    runtimeLocation,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });

export const refreshModelsExplicit = (
  target: { readonly upstreamId: string; readonly version: number },
  runtimeLocation: string | null,
  options?: RefreshModelsOptions,
): Promise<ModelsRefreshResult> =>
  runSavedRefresh({
    ...target,
    mode: 'explicit',
    runtimeLocation,
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  });

export const refreshAllUpstreamModels = async (
  runtimeLocation: string | null,
  withPluginLease?: WithPluginLease,
  nowMs = Date.now(),
): Promise<void> => {
  const repo = getRepo();
  const runOne = async (upstreamId: string, version: number): Promise<void> => {
    try {
      await refreshModels({ upstreamId, version }, runtimeLocation);
    } catch (error) {
      console.error(`[models-refresh] scheduled refresh failed for ${upstreamId}`, error);
    }
  };

  if (withPluginLease === undefined) {
    const candidates = await listDueModelsRefresh(repo, nowMs);
    await Promise.all(candidates.map(candidate => runOne(candidate.id, candidate.version)));
    return;
  }

  const rows = await repo.upstreams.listEnabledModelsCacheRows();
  for (const [kind, kindRows] of groupRowsByKind(rows)) {
    await withPluginLease({ upstreams: [kind] }, async () => {
      const registration = upstreamRegistry.find(kind);
      if (registration === undefined) return;
      const due = kindRows.filter(row => isRowDueForModelsRefresh(row, nowMs));
      const extraRequirements = registration.modelRefreshPluginRequirements;
      await Promise.all(due.map(row => {
        const extra = extraRequirements?.(row);
        if (extra === undefined) return runOne(row.id, row.version);
        return withPluginLease(extra, () => runOne(row.id, row.version));
      }));
    });
  }
};

export const scheduleUpstreamModelsRefresh = (
  record: Pick<StoredUpstreamRecord, 'id' | 'kind' | 'enabled' | 'version' | 'config'>,
  runtimeLocation: string | null,
  scheduler: BackgroundScheduler,
  withPluginLease?: WithPluginLease,
): void => {
  if (!record.enabled || upstreamRegistry.find(record.kind) === undefined || !upstreamRequiresNetworkForModels(record)) return;
  const run = () => refreshModels({ upstreamId: record.id, version: record.version }, runtimeLocation);
  scheduler(
    withModelsRefreshPluginLease(record, withPluginLease, run)
      .catch(error => console.error(`[models-refresh] background refresh failed for ${record.id}`, error)),
  );
};
