import { beforeEach, expect, test } from 'vitest';

import { executeOperationToIr, parseWebSearchOperations, startBatchFetch, type WebSearchExecutionSession } from '../src/operations.ts';
import type { WebSearchFetchPageResult, WebSearchBackend } from '../src/types.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { assert } from '@floway-dev/test-utils';

beforeEach(() => { initRepo(new InMemoryRepo()); });

const sessionFor = (result: WebSearchFetchPageResult): WebSearchExecutionSession => {
  const backend: WebSearchBackend = {
    search: () => Promise.reject(new Error('search should not be called')),
    searchImages: () => Promise.reject(new Error('searchImages should not be called')),
    fetchPage: () => Promise.resolve(result),
  };
  return {
    getBackend: () => Promise.resolve({ type: 'enabled', backend: 'microsoft-web-iq', impl: backend }),
    filters: {},
    apiKeyId: 'key',
    pageCache: new Map(),
    includeSearchActionSources: false,
  };
};

const openOps = (urls: string[]) => {
  const parsed = parseWebSearchOperations({ open: urls.map(ref_id => ({ ref_id })) });
  assert(parsed.kind === 'ops');
  return { parsed, ops: parsed.ops.filter(op => op.kind === 'open') };
};

const page = (url: string, content = 'body') => ({
  url,
  title: 'title',
  content,
  truncated: false,
  fullContentBytes: content.length,
});

test('open_page pairs one remaining redirected page after exact matches are claimed', async () => {
  const exactUrl = 'https://example.com/page';
  const redirectedUrl = 'https://www.openai.com';
  const { parsed, ops } = openOps([exactUrl, redirectedUrl]);
  const session = sessionFor({
    type: 'ok',
    pages: [page(exactUrl, 'exact'), page('https://openai.com/', 'redirected')],
    failures: [],
  });
  const batch = await startBatchFetch(parsed, session);

  const exact = await executeOperationToIr(ops[0], session, batch);
  const redirected = await executeOperationToIr(ops[1], session, batch);
  expect(exact.results[0]).toMatchObject({ url: exactUrl, snippet: 'exact' });
  expect(redirected.results[0]).toMatchObject({ url: redirectedUrl, snippet: 'redirected' });
});

test('open_page does not guess when multiple redirected pages are ambiguous', async () => {
  const urls = ['https://www.one.test', 'https://www.two.test'];
  const { parsed, ops } = openOps(urls);
  const session = sessionFor({
    type: 'ok',
    pages: [page('https://one.test/'), page('https://two.test/')],
    failures: [],
  });
  const batch = await startBatchFetch(parsed, session);

  for (const op of ops) {
    const ir = await executeOperationToIr(op, session, batch);
    expect(ir.results[0]?.snippet).toContain('No page returned');
  }
});

test('web-search rethrows backend errors only when session.signal is aborted', async () => {
  const strayAbort = new DOMException('provider timeout', 'AbortError');
  const active = new AbortController();
  const makeSession = (signal: AbortSignal): WebSearchExecutionSession => ({
    getBackend: () => Promise.resolve({
      type: 'enabled',
      backend: 'microsoft-web-iq',
      impl: {
        search: () => Promise.reject(strayAbort),
        searchImages: () => Promise.reject(strayAbort),
        fetchPage: () => Promise.reject(strayAbort),
      },
    }),
    filters: {},
    apiKeyId: 'key',
    pageCache: new Map(),
    includeSearchActionSources: false,
    signal,
  });

  const searchParsed = parseWebSearchOperations({ search_query: [{ q: 'floway' }] });
  assert(searchParsed.kind === 'ops');
  const searchOp = searchParsed.ops[0]!;
  const activeSearchIr = await executeOperationToIr(searchOp, makeSession(active.signal), new Map());
  expect(activeSearchIr.results[0]?.snippet).toContain('provider timeout');

  const { parsed: openParsed, ops: openList } = openOps(['https://example.com/slow']);
  const activeBatch = await startBatchFetch(openParsed, makeSession(active.signal));
  const activeOpenIr = await executeOperationToIr(openList[0]!, makeSession(active.signal), activeBatch);
  expect(activeOpenIr.results[0]?.snippet).toContain('provider timeout');

  const aborted = new AbortController();
  aborted.abort(strayAbort);
  await expect(executeOperationToIr(searchOp, makeSession(aborted.signal), new Map())).rejects.toBe(strayAbort);
  await expect(startBatchFetch(openParsed, makeSession(aborted.signal))).rejects.toBe(strayAbort);
});
