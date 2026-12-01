import { expect, test } from 'vitest';

import { createLocalWebSearchOperation } from '../../../../../src/data-plane/pipelines/search/local-web-search/operation.ts';
import type { WebSearchBackend } from '../../../../../src/tools/web-search/types.ts';
import { createTestGatewayServices, createTestHost } from '../../common/helpers.ts';

test('localWebSearch operation runs provider mode and records usage through localWebSearch.repo', async () => {
  const { repo, apiKey, services } = createTestGatewayServices();
  const mockBackend: WebSearchBackend = {
    async search(request) {
      return {
        type: 'ok',
        results: [{
          source: 'https://example.org/a',
          title: 'Example A',
          content: [{ type: 'text', text: `Hits for ${request.query}` }],
        }],
      };
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };

  const localServices = {
    localWebSearch: {
      ...services.localWebSearch,
      getBackend: async () => ({ type: 'enabled' as const, backend: 'jina' as const, impl: mockBackend }),
    },
  };

  const operation = createLocalWebSearchOperation();
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'provider',
      query: { query: 'typescript pipeline' },
    },
  }, { services: localServices });

  const answer = await call;
  expect(answer.http).toBeNull();
  expect(answer.webSearch.kind).toBe('provider');
  if (answer.webSearch.kind === 'provider') {
    expect(answer.webSearch.result.type).toBe('ok');
    if (answer.webSearch.result.type === 'ok') {
      expect(answer.webSearch.result.results[0]!.title).toBe('Example A');
    }
  }
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const webSearchRows = await repo.webSearchUsage.listAll();
  expect(webSearchRows).toHaveLength(1);
  expect(webSearchRows[0]!.keyId).toBe(apiKey.id);
  expect(webSearchRows[0]!.backend).toBe('jina');
  expect(webSearchRows[0]!.requests).toBe(1);
});

test('localWebSearch operation supports single and multi-search operations and enforces three-state abort-first semantics', async () => {
  const { services } = createTestGatewayServices();
  const operation = createLocalWebSearchOperation();

  const okBackend: WebSearchBackend = {
    async search(request) {
      return {
        type: 'ok',
        results: [{
          source: `https://example.org/${encodeURIComponent(request.query)}`,
          title: `Title ${request.query}`,
          content: [{ type: 'text', text: `Snippet ${request.query}` }],
        }],
      };
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const okServices = {
    localWebSearch: {
      ...services.localWebSearch,
      getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: okBackend }),
    },
  };

  // Single + multi-search operations
  const hOps = createTestHost();
  const cSingle = hOps.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: true,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'one' } },
    },
  }, { services: okServices });
  const aSingle = await cSingle;
  expect(aSingle.webSearch.kind).toBe('operations');
  hOps.host.discard(cSingle);

  const cMulti = hOps.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: {
        kind: 'multi-search',
        searches: [{ kind: 'search', arrayIndex: 0, query: 'alpha' }, { kind: 'search', arrayIndex: 1, query: 'beta' }],
      },
    },
  }, { services: okServices });
  const aMulti = await cMulti;
  expect(aMulti.webSearch.kind).toBe('operations');
  hOps.host.discard(cMulti);
  hOps.host.close();
  await hOps.flushBackground();
  expect(hOps.errors).toEqual([]);

  // Pre-aborted -> returns { kind: 'abort' } without invoking backend
  let invoked = false;
  const hPreAbort = createTestHost();
  hPreAbort.controller.abort(new Error('already cancelled'));
  const cPreAbort = hPreAbort.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: { kind: 'provider', query: { query: 'never' } },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => {
          invoked = true;
          return { type: 'enabled' as const, backend: 'tavily' as const, impl: okBackend };
        },
      },
    },
  });
  const aPreAbort = await cPreAbort;
  expect(invoked).toBe(false);
  expect(aPreAbort.webSearch.kind).toBe('abort');
  hPreAbort.host.discard(cPreAbort);
  hPreAbort.host.close();
  await hPreAbort.flushBackground();
  expect(hPreAbort.errors).toEqual([]);

  // In-flight abort error caused by signal.reason -> returns { kind: 'abort' }
  const hInFlight = createTestHost();
  const abortReason = new Error('client disconnected');
  const abortingBackend: WebSearchBackend = {
    async search() {
      hInFlight.controller.abort(abortReason);
      throw abortReason;
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cInFlight = hInFlight.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: { kind: 'provider', query: { query: 'inflight' } },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: abortingBackend }),
      },
    },
  });
  const aInFlight = await cInFlight;
  expect(aInFlight.webSearch).toEqual({ kind: 'abort', cause: abortReason });
  hInFlight.host.discard(cInFlight);
  hInFlight.host.close();
  await hInFlight.flushBackground();
  expect(hInFlight.errors).toEqual([]);

  // Bug throw unrelated to abort reason -> panics (never misclassified as abort!)
  const hBug = createTestHost();
  const bugBackend: WebSearchBackend = {
    async search() {
      hBug.controller.abort(new Error('unrelated abort'));
      throw new TypeError('internal backend bug');
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cBug = hBug.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: { kind: 'provider', query: { query: 'bug' } },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: bugBackend }),
      },
    },
  });
  await expect(cBug).rejects.toThrow('internal backend bug');
  hBug.host.close();
  await hBug.flushBackground();
  expect(hBug.errors).toEqual([]);

  // Operations mode in-flight abort: backend returns `{ type: 'error' }` while aborted -> `{ kind: 'abort' }`
  const hOpErrAbort = createTestHost();
  const opAbortReason = new Error('client disconnected during operations');
  const opErrAbortBackend: WebSearchBackend = {
    async search() {
      hOpErrAbort.controller.abort(opAbortReason);
      return { type: 'error', errorCode: 'unavailable', message: 'The operation was aborted' };
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cOpErrAbort = hOpErrAbort.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'abort-err' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: opErrAbortBackend }),
      },
    },
  });
  expect((await cOpErrAbort).webSearch).toEqual({ kind: 'abort', cause: opAbortReason });
  hOpErrAbort.host.discard(cOpErrAbort);
  hOpErrAbort.host.close();
  await hOpErrAbort.flushBackground();
  expect(hOpErrAbort.errors).toEqual([]);

  // Operations mode in-flight abort: backend throws custom non-AbortError signal.reason -> `{ kind: 'abort' }`
  const hOpThrowAbort = createTestHost();
  const customReason = new Error('custom non-abort-error reason');
  const opThrowAbortBackend: WebSearchBackend = {
    async search() {
      hOpThrowAbort.controller.abort(customReason);
      throw customReason;
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cOpThrowAbort = hOpThrowAbort.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'abort-throw' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: opThrowAbortBackend }),
      },
    },
  });
  expect((await cOpThrowAbort).webSearch).toEqual({ kind: 'abort', cause: customReason });
  hOpThrowAbort.host.discard(cOpThrowAbort);
  hOpThrowAbort.host.close();
  await hOpThrowAbort.flushBackground();
  expect(hOpThrowAbort.errors).toEqual([]);

  // Operations mode: backend returns `{ type: 'ok' }` despite late abort -> keeps success
  const hOpLateOk = createTestHost();
  const opLateOkBackend: WebSearchBackend = {
    async search(req) {
      hOpLateOk.controller.abort(new Error('late disconnect'));
      return {
        type: 'ok',
        results: [{ source: 'https://example.org/ok', title: 'Late OK', content: [{ type: 'text', text: req.query }] }],
      };
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cOpLateOk = hOpLateOk.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'late-ok' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: opLateOkBackend }),
      },
    },
  });
  expect((await cOpLateOk).webSearch.kind).toBe('operations');
  hOpLateOk.host.discard(cOpLateOk);
  hOpLateOk.host.close();
  await hOpLateOk.flushBackground();
  expect(hOpLateOk.errors).toEqual([]);

  // Operations mode: unrelated TypeError thrown while aborted -> panics (not misclassified as abort or 200 error snippet)
  const hOpBug = createTestHost();
  const opBugBackend: WebSearchBackend = {
    async search() {
      hOpBug.controller.abort(new Error('unrelated abort'));
      throw new TypeError('operations backend bug');
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };
  const cOpBug = hOpBug.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'op-bug' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: opBugBackend }),
      },
    },
  });
  await expect(cOpBug).rejects.toThrow('operations backend bug');
  hOpBug.host.close();
  await hOpBug.flushBackground();
  expect(hOpBug.errors).toEqual([]);

  // Partial-batch fetchPage abort: URL A succeeds, URL B aborts mid-batch -> surfaces as `{ kind: 'abort' }` and records zero usage
  const { repo: partialRepo, services: partialBaseServices } = createTestGatewayServices();
  const hPartial = createTestHost();
  const partialAbortReason = new Error('aborted during partial fetchPage');
  const partialBackend: WebSearchBackend = {
    async search() {
      throw new Error('search should not be called');
    },
    async fetchPage() {
      hPartial.controller.abort(partialAbortReason);
      return {
        type: 'ok',
        pages: [{ url: 'https://example.org/a', title: 'A', content: 'body a', truncated: false, fullContentBytes: 6 }],
        failures: [{ url: 'https://example.org/b', errorCode: 'unavailable', message: 'aborted' }],
      };
    },
  };
  const cPartial = hPartial.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'open', arrayIndex: 0, url: 'https://example.org/b' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...partialBaseServices.localWebSearch,
        getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: partialBackend }),
      },
    },
  });
  expect((await cPartial).webSearch).toEqual({ kind: 'abort', cause: partialAbortReason });
  expect(await partialRepo.webSearchUsage.listAll()).toEqual([]);
  hPartial.host.discard(cPartial);
  hPartial.host.close();
  await hPartial.flushBackground();
  expect(hPartial.errors).toEqual([]);

  // Backend resolves unavailable while signal aborts -> `{ kind: 'abort' }` instead of error snippet
  const hUnavailAbort = createTestHost();
  const unavailReason = new Error('aborted while resolving backend');
  const cUnavailAbort = hUnavailAbort.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    webSearch: {
      kind: 'operations',
      filters: {},
      includeSearchActionSources: false,
      operations: { kind: 'single', operation: { kind: 'search', arrayIndex: 0, query: 'unavail-abort' } },
    },
  }, {
    services: {
      localWebSearch: {
        ...services.localWebSearch,
        getBackend: async () => {
          hUnavailAbort.controller.abort(unavailReason);
          return { type: 'disabled' as const };
        },
      },
    },
  });
  expect((await cUnavailAbort).webSearch).toEqual({ kind: 'abort', cause: unavailReason });
  hUnavailAbort.host.discard(cUnavailAbort);
  hUnavailAbort.host.close();
  await hUnavailAbort.flushBackground();
  expect(hUnavailAbort.errors).toEqual([]);
});
