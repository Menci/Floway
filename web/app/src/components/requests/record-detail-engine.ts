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
import type { DumpBody, DumpRecord, DumpResponseBody } from '@floway-dev/gateway-contracts';
import { errorMessage, errorMessageFromPayload } from '@floway-dev/web-lib';

export type RecordDetailSource = 'request' | 'upstreamRequest' | 'upstreamResponse' | 'response';
export type RecordDetailView = 'collected' | 'events' | 'raw';

export type RecordDetailSummary = ReturnType<typeof summarizeRecord>;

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

type CachedRecordEntry = ReturnType<typeof createCachedRecordEntry>;

export const recordViewCacheKey = (
  source: RecordDetailSource,
  index: number,
  view: RecordDetailView,
): string => `${source}:${index}:${view}`;

export const defaultExchangeIndexOf = (summary: Pick<RecordDetailSummary, 'exchanges'>): number =>
  Math.max(0, summary.exchanges.length - 1);

type RawCapture = NonNullable<DumpRecord['capture']>['response'];

const responseSummary = (body: DumpResponseBody, raw: RawCapture, collected: CollectedStream | null) => ({
  bodyType: body.type,
  streamEventCount: body.type === 'stream' ? body.events.length : 0,
  raw: raw && { complete: raw.complete, error: raw.error, encoding: raw.body.encoding },
  collectedError: collected?.error,
  truncated: collected?.truncated,
});

const bytes = (part: { body: DumpBody } | undefined): DumpResponseBody =>
  part ? { type: 'bytes', body: part.body } : { type: 'none' };

// Only the final attempt can have a pre-translation response. Earlier
// attempts always use their own captured bytes, even when the last one streamed.
const upstreamBody = (record: DumpRecord, index: number) => {
  const exchanges = record.capture?.exchanges ?? [];
  const exchange = exchanges[index];
  const last = !exchange || index === exchanges.length - 1;
  const raw = exchange?.response ?? undefined;
  const body = last && record.response.upstream ? record.response.upstream.body : bytes(raw);
  return { exchange, last, raw, body };
};

const summarizeRecord = (
  record: DumpRecord,
  collected: CollectedStream | null,
  upstreamCollected: CollectedStream | null,
) => {
  const { request, response, meta, capture } = record;
  const upstream = response.upstream;
  const summarizeExchange = (index: number) => {
    const { exchange, raw, last, body } = upstreamBody(record, index);
    return {
      method: exchange?.request.method ?? request.method,
      endpoint: exchange?.request.url ?? request.path,
      requestHeaders: exchange?.request.headers ?? [],
      responseHeaders: exchange ? raw?.headers ?? [] : upstream?.headers ?? [],
      status: raw?.status ?? upstream?.status ?? null,
      responseStatus: raw?.status ?? null,
      error: exchange?.error,
      response: responseSummary(body, raw, last ? upstreamCollected : null),
    };
  };
  return {
    meta,
    method: request.method,
    endpoint: request.path,
    requestHeaders: request.headers,
    responseHeaders: response.headers,
    status: response.status,
    response: responseSummary(response.body, capture?.response, collected),
    exchanges: capture?.exchanges.map((_, index) => summarizeExchange(index)) ?? [],
    upstream: upstream && !capture?.exchanges.length ? summarizeExchange(0) : undefined,
  };
};

export const createCachedRecordEntry = (
  record: DumpRecord,
  collected: CollectedStream | null,
  upstreamCollected: CollectedStream | null,
) => ({
  record,
  collected,
  upstreamCollected,
  summary: summarizeRecord(record, collected, upstreamCollected),
  renderedViews: new Map<string, RenderedViewResult>(),
  renderedEvents: new Map<string, RenderedEventsResult>(),
});

const resolveSelection = (
  { record, collected, upstreamCollected }: CachedRecordEntry,
  source: RecordDetailSource,
  index: number,
) => {
  const { request, response } = record;
  switch (source) {
  case 'request':
    return { body: bytes(request), headers: request.headers };
  case 'response':
    return { body: response.body, headers: response.headers, raw: record.capture?.response, result: collected };
  case 'upstreamRequest': {
    const attempt = record.capture?.exchanges[index]?.request;
    return { body: bytes(attempt), headers: attempt?.headers ?? [] };
  }
  case 'upstreamResponse': {
    const { body, raw, last } = upstreamBody(record, index);
    return { body, headers: raw?.headers ?? response.upstream?.headers ?? [], raw, result: last ? upstreamCollected : null };
  }
  }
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
    const { text, isJson, decodeError } = renderBody(body.body, contentTypeOf(headers));
    rendered = { text, isJson, decodeError };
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

  const { body } = resolveSelection(entry, source, index);
  const { path, targetApi } = entry.record.meta;
  const kind = source === 'upstreamResponse' ? collectKindFromTargetApi(targetApi) : detectCollectKind(path);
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

export type RecordDetailEngine = ReturnType<typeof createRecordDetailEngine>;

export const loadedRecord = (entry: CachedRecordEntry) => ({
  ok: true as const,
  summary: entry.summary,
  initialView: renderViewFromEntry(entry, 'response', defaultExchangeIndexOf(entry.summary), 'collected'),
});

export const recordCacheKey = (keyId: string, recordId: string): string => `${keyId}\0${recordId}`;

const DEFAULT_MAX_CACHED_RECORDS = 3;

export const createRecordDetailEngine = (options?: {
  readonly maxCachedRecords?: number;
  readonly fetchImpl?: typeof fetch;
}) => {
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
    async loadRecord({ keyId, recordId, origin, token }: LoadRecordParams, signal?: AbortSignal): Promise<LoadRecordResult> {
      const key = recordCacheKey(keyId, recordId);
      if (cache.has(key)) return loadedRecord(requireEntry(key));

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
      const result = loadedRecord(entry);
      remember(key, entry);
      return result;
    },

    entry: requireEntry,
    clear: () => cache.clear(),
  };
};
