import { flowaySessionHeader } from '../../auth/session';
import { contentTypeOf, renderBody } from './body-render';
import { exportRecordFilename, serializeExportedRecordsJson } from './export';
import {
  collectKindFromTargetApi,
  collectStream,
  detectCollectKind,
  renderStreamEvents,
  streamEventsCopyText,
  type CollectedStream,
  type RenderedStreamEvent,
} from './stream-render';
import type { DumpRecord, DumpResponseBody } from '@floway-dev/gateway-contracts';
import { errorMessage, errorMessageFromPayload } from '@floway-dev/web-lib';

export type RecordDetailSource = 'request' | 'upstreamRequest' | 'upstreamResponse' | 'response';
export type RecordDetailView = 'collected' | 'events' | 'raw';

export interface RecordExchangeSummary {
  readonly upstreamId: string;
  readonly requestMethod: string;
  readonly requestUrl: string;
  readonly requestHeaders: Array<[string, string]>;
  readonly responseStatus: number | null;
  readonly responseHeaders: Array<[string, string]>;
  readonly responseComplete: boolean;
  readonly responseError: string | null;
  readonly hasRawResponse: boolean;
  readonly rawResponseEncoding: 'utf8' | 'base64' | null;
  readonly error: string | null;
}

export interface RecordDetailSummary {
  readonly meta: DumpRecord['meta'];
  readonly requestMethod: string;
  readonly requestPath: string;
  readonly requestHeaders: Array<[string, string]>;
  readonly responseStatus: number | null;
  readonly responseHeaders: Array<[string, string]>;
  readonly responseBodyType: DumpRecord['response']['body']['type'];
  readonly responseStreamEventCount: number;
  readonly hasRawResponse: boolean;
  readonly rawResponseComplete: boolean;
  readonly rawResponseError: string | null;
  readonly rawResponseEncoding: 'utf8' | 'base64' | null;
  readonly hasLegacyUpstream: boolean;
  readonly legacyUpstreamStatus: number | null;
  readonly legacyUpstreamHeaders: Array<[string, string]>;
  readonly legacyUpstreamBodyType: DumpRecord['response']['body']['type'] | null;
  readonly legacyUpstreamStreamEventCount: number;
  readonly exchanges: readonly RecordExchangeSummary[];
  readonly collectedError: string | null;
  readonly collectedTruncated: boolean;
  readonly upstreamCollectedError: string | null;
  readonly upstreamCollectedTruncated: boolean;
}

export interface RenderedViewResult {
  readonly text: string;
  readonly isJson: boolean;
  readonly decodeError: string | null;
}

export interface RenderedEventsResult {
  readonly events: RenderedStreamEvent[];
  readonly copyText: string;
}

export interface ExportedRecordResult {
  readonly bytes: ArrayBuffer;
  readonly filename: string;
}

export type LoadRecordResult =
  | {
    readonly ok: true;
    readonly summary: RecordDetailSummary;
    readonly initialView: RenderedViewResult;
  }
  | {
    readonly ok: false;
    readonly status: number;
    readonly error: string;
  };

export interface CachedRecordEntry {
  readonly record: DumpRecord;
  readonly collected: CollectedStream | null;
  readonly upstreamCollected: CollectedStream | null;
  readonly summary: RecordDetailSummary;
  readonly renderedViews: Map<string, RenderedViewResult>;
  readonly renderedEvents: Map<string, RenderedEventsResult>;
}

export const recordViewCacheKey = (
  source: RecordDetailSource,
  index: number,
  view: RecordDetailView,
): string => `${source}:${index}:${view}`;

export const defaultExchangeIndexOf = (summary: Pick<RecordDetailSummary, 'exchanges'>): number =>
  Math.max(0, summary.exchanges.length - 1);

export const summarizeRecord = (
  record: DumpRecord,
  collected: CollectedStream | null,
  upstreamCollected: CollectedStream | null,
): RecordDetailSummary => {
  const exchanges = (record.capture?.exchanges ?? []).map((exchange): RecordExchangeSummary => ({
    upstreamId: exchange.upstreamId,
    requestMethod: exchange.request.method,
    requestUrl: exchange.request.url,
    requestHeaders: exchange.request.headers,
    responseStatus: exchange.response?.status ?? null,
    responseHeaders: exchange.response?.headers ?? [],
    responseComplete: exchange.response?.complete ?? true,
    responseError: exchange.response?.error ?? null,
    hasRawResponse: exchange.response !== null,
    rawResponseEncoding: exchange.response?.body.encoding ?? null,
    error: exchange.error,
  }));
  const legacy = record.response.upstream;
  const rawResponse = record.capture?.response;

  return {
    meta: record.meta,
    requestMethod: record.request.method,
    requestPath: record.request.path,
    requestHeaders: record.request.headers,
    responseStatus: record.response.status,
    responseHeaders: record.response.headers,
    responseBodyType: record.response.body.type,
    responseStreamEventCount: record.response.body.type === 'stream' ? record.response.body.events.length : 0,
    hasRawResponse: rawResponse !== undefined,
    rawResponseComplete: rawResponse?.complete ?? true,
    rawResponseError: rawResponse?.error ?? null,
    rawResponseEncoding: rawResponse?.body.encoding ?? null,
    hasLegacyUpstream: legacy !== undefined,
    legacyUpstreamStatus: legacy?.status ?? null,
    legacyUpstreamHeaders: legacy?.headers ?? [],
    legacyUpstreamBodyType: legacy?.body.type ?? null,
    legacyUpstreamStreamEventCount: legacy?.body.type === 'stream' ? legacy.body.events.length : 0,
    exchanges,
    collectedError: collected?.error ?? null,
    collectedTruncated: collected?.truncated ?? false,
    upstreamCollectedError: upstreamCollected?.error ?? null,
    upstreamCollectedTruncated: upstreamCollected?.truncated ?? false,
  };
};

export const createCachedRecordEntry = (
  record: DumpRecord,
  collected: CollectedStream | null,
  upstreamCollected: CollectedStream | null,
): CachedRecordEntry => ({
  record,
  collected,
  upstreamCollected,
  summary: summarizeRecord(record, collected, upstreamCollected),
  renderedViews: new Map(),
  renderedEvents: new Map(),
});

const resolveSelection = (
  entry: CachedRecordEntry,
  source: RecordDetailSource,
  index: number,
) => {
  const { record, collected, upstreamCollected } = entry;
  const exchanges = record.capture?.exchanges ?? [];
  const upstream = source === 'upstreamRequest' || source === 'upstreamResponse';
  const request = source === 'request' || source === 'upstreamRequest';
  const exchange = upstream ? exchanges[index] : undefined;
  const legacy = record.response.upstream;
  const headers = upstream
    ? (request ? exchange?.request.headers : exchange?.response?.headers ?? legacy?.headers) ?? []
    : request
      ? record.request.headers
      : record.response.headers;
  const raw = request ? undefined : upstream ? exchange?.response ?? undefined : record.capture?.response;
  const result = request
    ? null
    : upstream
      ? (!exchange || index === exchanges.length - 1 ? upstreamCollected : null)
      : collected;
  const kind = upstream ? collectKindFromTargetApi(record.meta.targetApi) : detectCollectKind(record.meta.path);
  const body: DumpResponseBody = (() => {
    if (!upstream) {
      return request ? { type: 'bytes', body: record.request.body } : record.response.body;
    }
    if (request) {
      return exchange ? { type: 'bytes', body: exchange.request.body } : { type: 'none' };
    }
    if ((!exchange || index === exchanges.length - 1) && legacy) {
      return legacy.body;
    }
    return raw ? { type: 'bytes', body: raw.body } : { type: 'none' };
  })();

  return { body, headers, kind, raw, result };
};

export const renderViewFromEntry = (
  entry: CachedRecordEntry,
  source: RecordDetailSource,
  index: number,
  view: RecordDetailView,
): RenderedViewResult => {
  const key = recordViewCacheKey(source, index, view);
  const cached = entry.renderedViews.get(key);
  if (cached !== undefined) return cached;

  const { body, headers, raw, result } = resolveSelection(entry, source, index);
  let rendered: RenderedViewResult;
  if (view === 'raw' && raw) {
    rendered = { text: raw.body.data, isJson: false, decodeError: null };
  } else if (body.type === 'bytes') {
    const formatted = renderBody(body.body, contentTypeOf(headers));
    rendered = {
      text: formatted.text,
      isJson: formatted.isJson,
      decodeError: formatted.decodeError,
    };
  } else {
    rendered = {
      text: result?.result == null ? '' : JSON.stringify(result.result, null, 2),
      isJson: true,
      decodeError: null,
    };
  }

  entry.renderedViews.set(key, rendered);
  return rendered;
};

export const renderEventsFromEntry = (
  entry: CachedRecordEntry,
  source: RecordDetailSource,
  index: number,
): RenderedEventsResult => {
  const key = `${source}:${index}`;
  const cached = entry.renderedEvents.get(key);
  if (cached !== undefined) return cached;

  const { body, kind } = resolveSelection(entry, source, index);
  const events = body.type === 'stream' ? body.events : [];
  const rendered: RenderedEventsResult = {
    events: renderStreamEvents(kind, events),
    copyText: streamEventsCopyText(kind, events),
  };
  entry.renderedEvents.set(key, rendered);
  return rendered;
};

export const exportEntry = (entry: CachedRecordEntry): ExportedRecordResult => {
  const bytes = new TextEncoder().encode(serializeExportedRecordsJson([entry.record]));
  return {
    bytes: bytes.buffer,
    filename: exportRecordFilename(entry.record.meta.id),
  };
};

export interface LoadRecordParams {
  readonly keyId: string;
  readonly recordId: string;
  readonly origin: string;
  readonly token: string | null;
}

export interface RecordDetailEngine {
  readonly loadRecord: (params: LoadRecordParams, signal?: AbortSignal) => Promise<LoadRecordResult>;
  readonly renderView: (
    cacheKey: string,
    source: RecordDetailSource,
    index: number,
    view: RecordDetailView,
  ) => RenderedViewResult;
  readonly renderEvents: (
    cacheKey: string,
    source: RecordDetailSource,
    index: number,
  ) => RenderedEventsResult;
  readonly exportRecord: (cacheKey: string) => ExportedRecordResult;
  readonly clear: () => void;
}

export const recordCacheKey = (keyId: string, recordId: string): string => `${keyId}\0${recordId}`;

const DEFAULT_MAX_CACHED_RECORDS = 3;

export const createRecordDetailEngine = (options?: {
  readonly maxCachedRecords?: number;
  readonly fetchImpl?: typeof fetch;
}): RecordDetailEngine => {
  const maxCachedRecords = options?.maxCachedRecords ?? DEFAULT_MAX_CACHED_RECORDS;
  const cache = new Map<string, CachedRecordEntry>();

  const remember = (key: string, entry: CachedRecordEntry): void => {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxCachedRecords) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  const requireEntry = (key: string): CachedRecordEntry => {
    const entry = cache.get(key);
    if (entry === undefined) {
      throw new Error(`Request record is not cached in detail engine: ${key}`);
    }
    remember(key, entry);
    return entry;
  };

  return {
    async loadRecord({ keyId, recordId, origin, token }, signal) {
      const key = recordCacheKey(keyId, recordId);
      const cached = cache.get(key);
      if (cached !== undefined) {
        remember(key, cached);
        const initialView = renderViewFromEntry(
          cached,
          'response',
          defaultExchangeIndexOf(cached.summary),
          'collected',
        );
        return { ok: true, summary: cached.summary, initialView };
      }

      const fetchFn = options?.fetchImpl ?? fetch;
      const path = `/api/dump/keys/${encodeURIComponent(keyId)}/records/${encodeURIComponent(recordId)}`;
      const url = origin ? `${origin}${path}` : path;
      const headers = new Headers();
      if (token) headers.set(flowaySessionHeader, token);

      let response: Response;
      try {
        response = await fetchFn(url, { headers, ...(signal === undefined ? {} : { signal }) });
      } catch (error) {
        return { ok: false, status: 0, error: errorMessage(error) };
      }

      if (!response.ok) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          // Non-JSON error responses fall back to the HTTP status.
        }
        return {
          ok: false,
          status: response.status,
          error: errorMessageFromPayload(body) ?? `HTTP ${response.status}`,
        };
      }

      let record: DumpRecord;
      try {
        record = (await response.json()) as DumpRecord;
      } catch (error) {
        return { ok: false, status: response.status, error: errorMessage(error) };
      }
      if (signal?.aborted) {
        return { ok: false, status: 0, error: 'Aborted' };
      }

      const collectKind = detectCollectKind(record.meta.path);
      const streamEvents = record.response.body.type === 'stream' ? record.response.body.events : [];
      const collected = collectKind && streamEvents.length ? await collectStream(collectKind, streamEvents) : null;
      if (signal?.aborted) {
        return { ok: false, status: 0, error: 'Aborted' };
      }

      const upstreamCollectKind = record.meta.targetApi ? collectKindFromTargetApi(record.meta.targetApi) : null;
      const upstreamStreamEvents = record.response.upstream?.body.type === 'stream' ? record.response.upstream.body.events : [];
      const upstreamCollected = upstreamCollectKind && upstreamStreamEvents.length
        ? await collectStream(upstreamCollectKind, upstreamStreamEvents)
        : null;
      if (signal?.aborted) {
        return { ok: false, status: 0, error: 'Aborted' };
      }

      const entry = createCachedRecordEntry(record, collected, upstreamCollected);
      const initialView = renderViewFromEntry(
        entry,
        'response',
        defaultExchangeIndexOf(entry.summary),
        'collected',
      );
      remember(key, entry);

      return { ok: true, summary: entry.summary, initialView };
    },

    renderView(key, source, index, view) {
      return renderViewFromEntry(requireEntry(key), source, index, view);
    },

    renderEvents(key, source, index) {
      return renderEventsFromEntry(requireEntry(key), source, index);
    },

    exportRecord(key) {
      return exportEntry(requireEntry(key));
    },

    clear() {
      cache.clear();
    },
  };
};
