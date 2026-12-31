import {
  createRecordDetailEngine,
  exportEntry,
  renderEventsFromEntry,
  renderViewFromEntry,
  type ExportedRecordResult,
  type LoadRecordParams,
  type LoadRecordResult,
  type RecordDetailEngine,
  type RecordDetailSource,
  type RecordDetailView,
  type RenderedEventsResult,
  type RenderedViewResult,
} from './record-detail-engine';
import { errorMessage } from '@floway-dev/web-lib';

export type RecordDetailWorkerRequest =
  | { readonly id: number; readonly type: 'load'; readonly params: LoadRecordParams }
  | {
    readonly id: number;
    readonly type: 'renderView';
    readonly cacheKey: string;
    readonly source: RecordDetailSource;
    readonly index: number;
    readonly view: RecordDetailView;
  }
  | {
    readonly id: number;
    readonly type: 'renderEvents';
    readonly cacheKey: string;
    readonly source: RecordDetailSource;
    readonly index: number;
  }
  | { readonly id: number; readonly type: 'export'; readonly cacheKey: string }
  | { readonly id: number; readonly type: 'clear' }
  | { readonly id: number; readonly type: 'cancel' };

export type RecordDetailWorkerResponse =
  | { readonly id: number; readonly type: 'load'; readonly result: LoadRecordResult }
  | { readonly id: number; readonly type: 'renderView'; readonly result: RenderedViewResult }
  | { readonly id: number; readonly type: 'renderEvents'; readonly result: RenderedEventsResult }
  | { readonly id: number; readonly type: 'export'; readonly result: ExportedRecordResult }
  | { readonly id: number; readonly type: 'clear' }
  | { readonly id: number; readonly type: 'error'; readonly message: string };

export interface RecordDetailWorkerScope {
  onmessage: ((event: MessageEvent<RecordDetailWorkerRequest>) => void) | null;
  postMessage: (message: RecordDetailWorkerResponse, transfer?: Transferable[]) => void;
}

export const attachRecordDetailWorker = (
  scope: RecordDetailWorkerScope,
  engine: RecordDetailEngine = createRecordDetailEngine(),
): void => {
  const controllers = new Map<number, AbortController>();

  scope.onmessage = event => {
    const message = event.data;
    if (message.type === 'cancel') {
      controllers.get(message.id)?.abort();
      controllers.delete(message.id);
      return;
    }

    if (message.type === 'clear') {
      engine.clear();
      scope.postMessage({ id: message.id, type: 'clear' });
      return;
    }

    if (message.type === 'load') {
      const controller = new AbortController();
      controllers.set(message.id, controller);
      void engine.loadRecord(message.params, controller.signal).then(
        result => {
          controllers.delete(message.id);
          if (controller.signal.aborted) return;
          scope.postMessage({ id: message.id, type: 'load', result });
        },
        (error: unknown) => {
          controllers.delete(message.id);
          if (controller.signal.aborted) return;
          scope.postMessage({ id: message.id, type: 'error', message: errorMessage(error) });
        },
      );
      return;
    }

    try {
      switch (message.type) {
      case 'renderView': {
        const result = renderViewFromEntry(engine.entry(message.cacheKey), message.source, message.index, message.view);
        scope.postMessage({ id: message.id, type: 'renderView', result });
        return;
      }
      case 'renderEvents': {
        const result = renderEventsFromEntry(engine.entry(message.cacheKey), message.source, message.index);
        scope.postMessage({ id: message.id, type: 'renderEvents', result });
        return;
      }
      case 'export': {
        const result = exportEntry(engine.entry(message.cacheKey));
        scope.postMessage({ id: message.id, type: 'export', result }, [result.bytes]);
        return;
      }
      }
    } catch (error) {
      scope.postMessage({ id: message.id, type: 'error', message: errorMessage(error) });
    }
  };
};

// Only bind automatically when running inside a real dedicated Web Worker
// (never when imported into Vitest/happy-dom or SSR for protocol unit tests).
if (typeof document === 'undefined' && typeof self !== 'undefined' && typeof (self as unknown as Partial<RecordDetailWorkerScope>).postMessage === 'function') {
  attachRecordDetailWorker(self as unknown as RecordDetailWorkerScope);
}
