import { beforeEach, test } from 'vitest';

import { fetchPageAndRecordUsage } from '../src/fetch-page.ts';
import type { WebSearchFetchPageResult } from '../src/types.ts';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const okResult: WebSearchFetchPageResult = { type: 'ok', pages: [], failures: [] };

let repo: InMemoryRepo;

beforeEach(() => {
  repo = new InMemoryRepo();
  initRepo(repo);
});

test('fetchPageAndRecordUsage records once per URL (one row, requests=N) on a multi-URL batch', async () => {
  await fetchPageAndRecordUsage({
    fetchPage: () => Promise.resolve(okResult),
    backendName: 'tavily',
    keyId: 'k1',
    request: { urls: ['https://a.com', 'https://b.com', 'https://c.com'], maxBytes: 10_240 },
  });

  const records = await repo.webSearchUsage.listAll();
  assertEquals(records.length, 1);
  assertEquals(records[0].requests, 3);
});

test('fetchPageAndRecordUsage rethrows AND records when provider call throws (try/finally semantics)', async () => {
  await assertRejects(
    () => fetchPageAndRecordUsage({
      fetchPage: () => Promise.reject(new Error('network down')),
      backendName: 'tavily',
      keyId: 'k1',
      request: { urls: ['https://a.com'], maxBytes: 10_240 },
    }),
    Error,
    'network down',
  );

  const records = await repo.webSearchUsage.listAll();
  assertEquals(records.length, 1);
  assertEquals(records[0].requests, 1);
});
