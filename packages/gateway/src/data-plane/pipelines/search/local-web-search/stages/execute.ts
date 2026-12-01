import {
  executeOperationToIr,
  runBackendSearchMulti,
  startBatchFetch,
  type WebSearchExecutionSession,
} from '../../../../../tools/web-search/operations.ts';
import { runWebSearchAndRecordUsage } from '../../../../../tools/web-search/search.ts';
import { localWebSearchSpace, type WebSearchRequest, type WebSearchResult } from '../lib/facts.ts';
import { isCausedBy, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isAbortError } from '@floway-dev/upstream';

const { defineStage } = localWebSearchSpace;

export const executeLocalWebSearch = defineStage({
  name: 'localWebSearch.execute',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      webSearch: required<WebSearchRequest>(),
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      webSearch: required<WebSearchResult>(),
    },
  },
  async execute({ webSearch }, scope) {
    const { signal, log, services: { localWebSearch } } = scope;
    if (signal.aborted) {
      return { http: null, webSearch: { kind: 'abort', cause: signal.reason } };
    }

    try {
      if (webSearch.kind === 'provider') {
        const backend = await localWebSearch.getBackend();
        if (backend.type !== 'enabled') {
          throw new Error('Local web search backend is unavailable after preflight');
        }
        const result = await runWebSearchAndRecordUsage({
          backend: backend.impl,
          backendName: backend.backend,
          keyId: localWebSearch.apiKeyId,
          request: { ...webSearch.query, signal },
          log,
          repo: localWebSearch.repo,
        });
        if (result.type !== 'ok' && signal.aborted) {
          return { http: null, webSearch: { kind: 'abort', cause: signal.reason } };
        }
        return { http: null, webSearch: { kind: 'provider', result } };
      }

      const { operations, filters, includeSearchActionSources, responseLength } = webSearch;
      const session: WebSearchExecutionSession = {
        ...(responseLength === undefined ? {} : { responseLength }),
        getBackend: () => localWebSearch.getBackend(),
        filters,
        apiKeyId: localWebSearch.apiKeyId,
        pageCache: localWebSearch.pageCache,
        includeSearchActionSources,
        signal,
        log,
        repo: localWebSearch.repo,
      };
      if (operations.kind === 'multi-search') {
        const result = await runBackendSearchMulti([...operations.searches], session);
        return { http: null, webSearch: { kind: 'operations', result } };
      }
      const { operation } = operations;
      const batch = await startBatchFetch({ kind: 'ops', ops: [operation] }, session);
      const result = await executeOperationToIr(operation, session, batch);
      return { http: null, webSearch: { kind: 'operations', result } };
    } catch (cause) {
      if (signal.aborted && (isCausedBy(cause, signal.reason) || isAbortError(cause))) {
        return { http: null, webSearch: { kind: 'abort', cause } };
      }
      throw cause;
    }
  },
});
