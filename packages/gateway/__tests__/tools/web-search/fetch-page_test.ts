import { beforeEach, expect, test, vi } from 'vitest';

import { initRepo } from '../../../src/repo/index.ts';
import { fetchPageAndRecordUsage } from '../../../src/tools/web-search/fetch-page.ts';
import type { WebSearchFetchPageResult, WebSearchBackend } from '../../../src/tools/web-search/types.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const okResult: WebSearchFetchPageResult = { type: 'ok', pages: [], failures: [] };

const stubBackend = (result: WebSearchFetchPageResult): WebSearchBackend => ({
  search: () => Promise.reject(new Error('search should not be called from fetch-page test')),
  fetchPage: () => Promise.resolve(result),
});

let repo: InMemoryRepo;

beforeEach(() => {
  repo = new InMemoryRepo();
  initRepo(repo);
});

test('fetchPageAndRecordUsage records once per URL (one row, requests=N) on a multi-URL batch', async () => {
  await fetchPageAndRecordUsage({
    backend: stubBackend(okResult),
    backendName: 'tavily',
    keyId: 'k1',
    request: { urls: ['https://a.com', 'https://b.com', 'https://c.com'] },
  });

  const records = await repo.webSearchUsage.listAll();
  assertEquals(records.length, 1);
  assertEquals(records[0].requests, 3);
});

test('fetchPageAndRecordUsage rethrows without recording usage when backend call throws or aborts', async () => {
  const throwing: WebSearchBackend = {
    search: () => Promise.reject(new Error('search should not be called from fetch-page test')),
    fetchPage: () => Promise.reject(new Error('network down')),
  };

  await assertRejects(
    () => fetchPageAndRecordUsage({
      backend: throwing,
      backendName: 'tavily',
      keyId: 'k1',
      request: { urls: ['https://a.com'] },
    }),
    Error,
    'network down',
  );

  expect(await repo.webSearchUsage.listAll()).toEqual([]);
});

test('fetchPageAndRecordUsage logs recording failure via structured log without masking result', async () => {
  const writeError = new Error('usage write failed');
  repo.webSearchUsage.record = () => Promise.reject(writeError);
  const consoleError = vi.spyOn(console, 'error');
  const errorCalls: Array<{ err: unknown; message: string }> = [];
  const log = {
    withError: (err: unknown) => ({
      error: (message: string) => { errorCalls.push({ err, message }); },
    }),
  } as unknown as WorkerScope['log'];

  try {
    const result = await fetchPageAndRecordUsage({
      backend: stubBackend(okResult),
      backendName: 'tavily',
      keyId: 'k1',
      request: { urls: ['https://a.com'] },
      log,
      repo,
    });
    assertEquals(result, okResult);
    expect(consoleError).not.toHaveBeenCalled();
    expect(errorCalls).toEqual([{ err: writeError, message: 'Web search usage record error' }]);
  } finally {
    consoleError.mockRestore();
  }
});

test('fetchPageAndRecordUsage skips usage on aborted error result and rethrows storage error when log is omitted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('canceled'));

  const abortedError = await fetchPageAndRecordUsage({
    backend: stubBackend({ type: 'error', errorCode: 'unavailable', message: 'aborted' }),
    backendName: 'tavily',
    keyId: 'k_aborted',
    request: { urls: ['https://a.com'], signal: controller.signal },
    repo,
  });
  expect(abortedError).toEqual({ type: 'error', errorCode: 'unavailable', message: 'aborted' });
  expect(await repo.webSearchUsage.listAll()).toEqual([]);

  const writeError = new Error('usage write failed');
  repo.webSearchUsage.record = () => Promise.reject(writeError);
  await expect(fetchPageAndRecordUsage({
    backend: stubBackend(okResult),
    backendName: 'tavily',
    keyId: 'k_no_log',
    request: { urls: ['https://a.com'] },
    repo,
  })).rejects.toBe(writeError);
});
