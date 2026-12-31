import { getSessionToken, invalidateSession } from '../../auth/session';
import {
  createRecordDetailEngine,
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
import { errorMessage } from '@floway-dev/web-lib';

export interface RecordDetailViewClient {
  renderView(source: RecordDetailSource, index: number, view: RecordDetailView): RenderedViewResult | Promise<RenderedViewResult>;
  renderEvents(source: RecordDetailSource, index: number): RenderedEventsResult | Promise<RenderedEventsResult>;
  exportRecord(): Promise<ExportedRecordResult>;
}

export interface LoadedRecordDetail {
  readonly editor: typeof import('@floway-dev/web-ui/body-editor').default | null;
  readonly summary: RecordDetailSummary | null;
  readonly initialView: RenderedViewResult | null;
  readonly recordError: string | null;
  readonly client: RecordDetailViewClient | null;
}

export const EMPTY_RECORD_DETAIL: LoadedRecordDetail = {
  editor: null,
  summary: null,
  initialView: null,
  recordError: null,
  client: null,
};

type WorkerCall = Exclude<RecordDetailWorkerRequest, { type: 'clear' | 'cancel' }>;
type WorkerResult<T extends WorkerCall['type']> = Extract<RecordDetailWorkerResponse, { type: T }>['result'];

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

  async request<T extends WorkerCall>(
    buildMessage: (id: number) => T,
    signal?: AbortSignal,
  ): Promise<WorkerResult<T['type']>> {
    signal?.throwIfAborted();
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const message = buildMessage(id);
    const { promise, resolve, reject } = Promise.withResolvers<RecordDetailWorkerResponse>();
    const onAbort = () => {
      if (!this.pending.delete(id)) return;
      worker.postMessage({ id, type: 'cancel' } satisfies RecordDetailWorkerRequest);
      reject(signal?.reason);
    };
    this.pending.set(id, { resolve, reject });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      worker.postMessage(message);
      const response = await promise;
      if (response.type !== message.type || !('result' in response)) {
        throw new Error(`Unexpected response to ${message.type}: ${response.type}`);
      }
      return response.result as WorkerResult<T['type']>;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.pending.delete(id);
    }
  }

  reset(): void {
    this.terminateWithError(new Error('Request detail worker reset'));
  }
}

const workerBridge = new WorkerRpcBridge();
let fallbackEngine: RecordDetailEngine | undefined;

const currentOrigin = (): string => {
  if (typeof location === 'undefined') return '';
  return location.origin && location.origin !== 'null' ? location.origin : '';
};

export const localViewClient = (entry: () => ReturnType<RecordDetailEngine['entry']>): RecordDetailViewClient => ({
  renderView: (source, index, view) => renderViewFromEntry(entry(), source, index, view),
  renderEvents: (source, index) => renderEventsFromEntry(entry(), source, index),
  exportRecord: async () => exportEntry(entry()),
});

export const loadRecordDetailOffThread = async (
  keyId: string,
  recordId: string,
  signal?: AbortSignal,
): Promise<Omit<LoadedRecordDetail, 'editor'>> => {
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
    try {
      result = await workerBridge.request(id => ({ id, type: 'load', params }), signal);
      client = {
        renderView: (source, index, view) => workerBridge.request(id => ({ id, type: 'renderView', cacheKey, source, index, view })),
        renderEvents: (source, index) => workerBridge.request(id => ({ id, type: 'renderEvents', cacheKey, source, index })),
        exportRecord: () => workerBridge.request(id => ({ id, type: 'export', cacheKey })),
      };
    } catch (error) {
      if (signal?.aborted) return EMPTY_RECORD_DETAIL;
      console.error('[requests] request detail worker failed:', error);
      return { ...EMPTY_RECORD_DETAIL, recordError: errorMessage(error) };
    }
  } else {
    const engine = fallbackEngine ??= createRecordDetailEngine();
    result = await engine.loadRecord(params, signal);
    client = localViewClient(() => engine.entry(cacheKey));
  }

  if (signal?.aborted) return EMPTY_RECORD_DETAIL;

  if (!result.ok) {
    if (result.status === 401) {
      invalidateSession(token);
    }
    return { ...EMPTY_RECORD_DETAIL, recordError: result.error };
  }

  return {
    summary: result.summary,
    initialView: result.initialView,
    recordError: null,
    client,
  };
};

export const resetRecordDetailClientForTesting = (): void => {
  workerBridge.reset();
  fallbackEngine?.clear();
  fallbackEngine = undefined;
};
