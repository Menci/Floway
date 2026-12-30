import { getSessionToken, invalidateSession } from '../../auth/session';
import {
  createCachedRecordEntry,
  createRecordDetailEngine,
  defaultExchangeIndexOf,
  exportEntry,
  recordCacheKey,
  renderEventsFromEntry,
  renderViewFromEntry,
  type ExportedRecordResult,
  type LoadRecordResult,
  type RecordDetailEngine,
  type RecordDetailSource,
  type RecordDetailSummary,
  type RecordDetailView,
  type RenderedEventsResult,
  type RenderedViewResult,
} from './record-detail-engine';
import type {
  RecordDetailWorkerRequest,
  RecordDetailWorkerResponse,
} from './record-detail.worker';
import RecordDetailWorker from './record-detail.worker?worker';
import type { CollectedStream } from './stream-render';
import type { DumpRecord } from '@floway-dev/gateway-contracts';
import { errorMessage } from '@floway-dev/web-lib';

export interface RecordDetailViewClient {
  readonly renderView: (
    source: RecordDetailSource,
    index: number,
    view: RecordDetailView,
  ) => Promise<RenderedViewResult>;
  readonly renderViewSync?: (
    source: RecordDetailSource,
    index: number,
    view: RecordDetailView,
  ) => RenderedViewResult;
  readonly renderEvents: (
    source: RecordDetailSource,
    index: number,
  ) => Promise<RenderedEventsResult>;
  readonly renderEventsSync?: (
    source: RecordDetailSource,
    index: number,
  ) => RenderedEventsResult;
  readonly exportRecord: () => Promise<ExportedRecordResult>;
}

export interface LoadedRecordDetail {
  readonly summary: RecordDetailSummary | null;
  readonly initialView: RenderedViewResult | null;
  readonly recordError: string | null;
  readonly client: RecordDetailViewClient | null;
}

export const EMPTY_RECORD_DETAIL: LoadedRecordDetail = {
  summary: null,
  initialView: null,
  recordError: null,
  client: null,
};

interface PendingRpc {
  readonly resolve: (response: RecordDetailWorkerResponse) => void;
  readonly reject: (error: Error) => void;
}

class WorkerRpcBridge {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();

  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker;
    const worker = new RecordDetailWorker();
    worker.onmessage = (event: MessageEvent<RecordDetailWorkerResponse>) => {
      const response = event.data;
      const entry = this.pending.get(response.id);
      if (entry === undefined) return;
      this.pending.delete(response.id);
      if (response.type === 'error') {
        entry.reject(new Error(response.message));
      } else {
        entry.resolve(response);
      }
    };
    worker.onerror = event => {
      const failure = new Error(event.message || 'Request detail worker failed');
      this.terminateWithError(failure);
    };
    this.worker = worker;
    return worker;
  }

  private terminateWithError(error: Error): void {
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
  }

  request<TResponse extends RecordDetailWorkerResponse>(
    buildMessage: (id: number) => RecordDetailWorkerRequest,
    signal?: AbortSignal,
  ): Promise<TResponse> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    }
    const worker = this.ensureWorker();
    const id = this.nextId;
    this.nextId += 1;

    return new Promise<TResponse>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        worker.postMessage({ id, type: 'cancel' } satisfies RecordDetailWorkerRequest);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: response => {
          signal?.removeEventListener('abort', onAbort);
          resolve(response as TResponse);
        },
        reject: error => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      worker.postMessage(buildMessage(id));
    });
  }

  reset(): void {
    this.terminateWithError(new Error('Request detail worker reset'));
  }
}

let workerBridge: WorkerRpcBridge | null = null;
let fallbackEngine: RecordDetailEngine | null = null;

const getFallbackEngine = (): RecordDetailEngine => {
  fallbackEngine ??= createRecordDetailEngine();
  return fallbackEngine;
};

const getWorkerBridge = (): WorkerRpcBridge => {
  workerBridge ??= new WorkerRpcBridge();
  return workerBridge;
};

const currentOrigin = (): string => {
  if (typeof location === 'undefined') return '';
  return location.origin && location.origin !== 'null' ? location.origin : '';
};

const buildWorkerViewClient = (bridge: WorkerRpcBridge, cacheKey: string): RecordDetailViewClient => ({
  async renderView(source, index, view) {
    const response = await bridge.request<Extract<RecordDetailWorkerResponse, { type: 'renderView' }>>(
      id => ({ id, type: 'renderView', cacheKey, source, index, view }),
    );
    return response.result;
  },
  async renderEvents(source, index) {
    const response = await bridge.request<Extract<RecordDetailWorkerResponse, { type: 'renderEvents' }>>(
      id => ({ id, type: 'renderEvents', cacheKey, source, index }),
    );
    return response.result;
  },
  async exportRecord() {
    const response = await bridge.request<Extract<RecordDetailWorkerResponse, { type: 'export' }>>(
      id => ({ id, type: 'export', cacheKey }),
    );
    return response.result;
  },
});

const buildFallbackViewClient = (engine: RecordDetailEngine, cacheKey: string): RecordDetailViewClient => ({
  renderView: (source, index, view) => Promise.resolve(engine.renderView(cacheKey, source, index, view)),
  renderViewSync: (source, index, view) => engine.renderView(cacheKey, source, index, view),
  renderEvents: (source, index) => Promise.resolve(engine.renderEvents(cacheKey, source, index)),
  renderEventsSync: (source, index) => engine.renderEvents(cacheKey, source, index),
  exportRecord: () => Promise.resolve(engine.exportRecord(cacheKey)),
});

export const loadRecordDetailOffThread = async (
  keyId: string,
  recordId: string,
  signal?: AbortSignal,
): Promise<LoadedRecordDetail> => {
  const token = getSessionToken();
  const params = {
    keyId,
    recordId,
    origin: currentOrigin(),
    token,
  };
  const cacheKey = recordCacheKey(keyId, recordId);

  let result: LoadRecordResult;
  let client: RecordDetailViewClient;

  if (typeof Worker !== 'undefined') {
    const bridge = getWorkerBridge();
    try {
      const response = await bridge.request<Extract<RecordDetailWorkerResponse, { type: 'load' }>>(
        id => ({ id, type: 'load', params }),
        signal,
      );
      result = response.result;
      client = buildWorkerViewClient(bridge, cacheKey);
    } catch (error) {
      if (signal?.aborted) return EMPTY_RECORD_DETAIL;
      console.error('[requests] request detail worker failed:', error);
      return {
        summary: null,
        initialView: null,
        recordError: errorMessage(error),
        client: null,
      };
    }
  } else {
    const engine = getFallbackEngine();
    result = await engine.loadRecord(params, signal);
    client = buildFallbackViewClient(engine, cacheKey);
  }

  if (signal?.aborted) return EMPTY_RECORD_DETAIL;

  if (!result.ok) {
    if (result.status === 401) {
      invalidateSession(token);
    }
    return {
      summary: null,
      initialView: null,
      recordError: result.error,
      client: null,
    };
  }

  return {
    summary: result.summary,
    initialView: result.initialView,
    recordError: null,
    client,
  };
};

// Builds a LoadedRecordDetail from an already-materialized DumpRecord (used by
// unit tests and callers that hold an in-memory record without a fetch).
export const createInlineRecordDetail = (
  record: DumpRecord,
  collected: CollectedStream | null,
  upstreamCollected: CollectedStream | null,
): LoadedRecordDetail => {
  const entry = createCachedRecordEntry(record, collected, upstreamCollected);
  const initialView = renderViewFromEntry(
    entry,
    'response',
    defaultExchangeIndexOf(entry.summary),
    'collected',
  );
  return {
    summary: entry.summary,
    initialView,
    recordError: null,
    client: {
      renderView: (source, index, view) => Promise.resolve(renderViewFromEntry(entry, source, index, view)),
      renderViewSync: (source, index, view) => renderViewFromEntry(entry, source, index, view),
      renderEvents: (source, index) => Promise.resolve(renderEventsFromEntry(entry, source, index)),
      renderEventsSync: (source, index) => renderEventsFromEntry(entry, source, index),
      exportRecord: () => Promise.resolve(exportEntry(entry)),
    },
  };
};

export const resetRecordDetailClientForTesting = (): void => {
  workerBridge?.reset();
  workerBridge = null;
  fallbackEngine?.clear();
  fallbackEngine = null;
};
