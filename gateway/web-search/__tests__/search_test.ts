import { expect, test, vi } from 'vitest';

import { createTavilyWebSearchBackend } from '../src/backends/tavily.ts';
import { runWebImageSearchAndRecordUsage, runWebSearchAndRecordUsage } from '../src/search.ts';
import type { WebSearchBackend } from '../src/types.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { assertEquals } from '@floway-dev/test-utils';

const stubUpstream = (search: WebSearchBackend['search']): WebSearchBackend => ({
  search,
  searchImages: () => Promise.reject(new Error('searchImages should not be called from search test')),
  fetchPage: () => Promise.reject(new Error('fetchPage should not be called from search test')),
});

test('text and image searches count provider rejections but skip locally invalid queries', async () => {
  const repo = new InMemoryRepo();
  const fetch = vi.fn(() => Promise.resolve(new Response('Bad query', { status: 400 })));
  const backend = createTavilyWebSearchBackend('tvly-test', { fetch });
  const options = { repo, backend, backendName: 'tavily', keyId: 'key_d' } as const;

  for (const search of [runWebSearchAndRecordUsage, runWebImageSearchAndRecordUsage]) {
    for (const query of ['   ', 'x'.repeat(1001)]) {
      const result = await search({ ...options, request: { query } });
      expect(result.type).toBe('error');
    }
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(await repo.webSearchUsage.listAll()).toEqual([]);

  const result = await runWebSearchAndRecordUsage({ ...options, request: { query: 'Floway' } });
  expect(result.type).toBe('error');
  expect(fetch).toHaveBeenCalledOnce();
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
});

test('runWebSearchAndRecordUsage returns provider result when recording fails', async () => {
  const repo = new InMemoryRepo();
  repo.webSearchUsage.record = () => Promise.reject(new Error('write failed'));
  initRepo(repo);

  const originalConsoleError = console.error;
  console.error = () => {};

  let result: Awaited<ReturnType<typeof runWebSearchAndRecordUsage>> | undefined;
  try {
    result = await runWebSearchAndRecordUsage({
      backendName: 'tavily',
      keyId: 'key_d',
      request: { query: 'React' },
      backend: stubUpstream(() => Promise.resolve({ type: 'ok', results: [] })),
    });
  } finally {
    console.error = originalConsoleError;
  }

  assertEquals(result, { type: 'ok', results: [] });
});
