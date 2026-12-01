import { expect, test, vi } from 'vitest';

import { initRepo } from '../../../src/repo/index.ts';
import { runWebSearchAndRecordUsage } from '../../../src/tools/web-search/search.ts';
import type { WebSearchBackend } from '../../../src/tools/web-search/types.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import type { WorkerScope } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

const stubBackend = (search: WebSearchBackend['search']): WebSearchBackend => ({
  search,
  fetchPage: () => Promise.reject(new Error('fetchPage should not be called from search test')),
});

const stubLog = () => {
  const errorCalls: Array<{ err: unknown; message: string }> = [];
  const log = {
    withError: (err: unknown) => ({
      error: (message: string) => { errorCalls.push({ err, message }); },
    }),
  } as unknown as WorkerScope['log'];
  return { log, errorCalls };
};

test('runWebSearchAndRecordUsage returns backend result and logs structured error when recording fails', async () => {
  const repo = new InMemoryRepo();
  const writeError = new Error('write failed');
  repo.webSearchUsage.record = () => Promise.reject(writeError);
  const consoleError = vi.spyOn(console, 'error');
  const { log, errorCalls } = stubLog();

  try {
    const result = await runWebSearchAndRecordUsage({
      backendName: 'tavily',
      keyId: 'key_d',
      request: { query: 'React' },
      backend: stubBackend(() => Promise.resolve({ type: 'ok', results: [] })),
      log,
      repo,
    });

    assertEquals(result, { type: 'ok', results: [] });
    expect(consoleError).not.toHaveBeenCalled();
    expect(errorCalls).toEqual([{ err: writeError, message: 'Web search usage record error' }]);
  } finally {
    consoleError.mockRestore();
  }
});

test('runWebSearchAndRecordUsage does not record usage when search throws or aborts', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);

  await expect(runWebSearchAndRecordUsage({
    backendName: 'tavily',
    keyId: 'key_err',
    request: { query: 'failure' },
    backend: stubBackend(() => Promise.reject(new Error('backend unreachable'))),
    repo,
  })).rejects.toThrow('backend unreachable');

  await expect(runWebSearchAndRecordUsage({
    backendName: 'tavily',
    keyId: 'key_abort',
    request: { query: 'aborted' },
    backend: stubBackend(() => Promise.reject(new DOMException('Aborted', 'AbortError'))),
    repo,
  })).rejects.toThrow('Aborted');

  expect(await repo.webSearchUsage.listAll()).toEqual([]);
});

test('runWebSearchAndRecordUsage writes to injected repo without touching global repo', async () => {
  const globalRepo = new InMemoryRepo();
  const localRepo = new InMemoryRepo();
  initRepo(globalRepo);

  await runWebSearchAndRecordUsage({
    backendName: 'jina',
    keyId: 'key_local',
    request: { query: 'Floway' },
    backend: stubBackend(() => Promise.resolve({ type: 'ok', results: [] })),
    repo: localRepo,
  });

  expect(await globalRepo.webSearchUsage.listAll()).toEqual([]);
  const rows = await localRepo.webSearchUsage.listAll();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ backend: 'jina', keyId: 'key_local', action: 'search', requests: 1 });
});

test('runWebSearchAndRecordUsage skips usage when aborted backend returns error result and rethrows storage error when log is omitted', async () => {
  const repo = new InMemoryRepo();
  const controller = new AbortController();
  controller.abort(new Error('canceled'));

  const abortedError = await runWebSearchAndRecordUsage({
    backendName: 'tavily',
    keyId: 'key_aborted_err',
    request: { query: 'canceled', signal: controller.signal },
    backend: stubBackend(() => Promise.resolve({ type: 'error', errorCode: 'unavailable', message: 'aborted' })),
    repo,
  });
  expect(abortedError).toEqual({ type: 'error', errorCode: 'unavailable', message: 'aborted' });
  expect(await repo.webSearchUsage.listAll()).toEqual([]);

  const writeError = new Error('repo unavailable');
  repo.webSearchUsage.record = () => Promise.reject(writeError);
  await expect(runWebSearchAndRecordUsage({
    backendName: 'tavily',
    keyId: 'key_no_log',
    request: { query: 'React' },
    backend: stubBackend(() => Promise.resolve({ type: 'ok', results: [] })),
    repo,
  })).rejects.toBe(writeError);
});
