import { expect, test, vi } from 'vitest';

import { createJinaWebSearchBackend } from '../../src/backends/jina.ts';
import { createMicrosoftWebIqWebSearchBackend } from '../../src/backends/microsoft-web-iq.ts';
import { createTavilyWebSearchBackend } from '../../src/backends/tavily.ts';
import { createSearchSession } from '../../src/execution/session.ts';
import type { SearchHit } from '../../src/ir/result.ts';
import type { WebSearchBackend, WebSearchBackendName } from '../../src/types.ts';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';

const sessionFor = (impl: Partial<WebSearchBackend>, backend: WebSearchBackendName = 'tavily') => {
  const repo = new InMemoryRepo();
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected backend method'); };
  const getBackend = vi.fn(async () => ({
    type: 'enabled' as const,
    backend,
    impl: { search: unexpected, searchImages: unexpected, fetchPage: unexpected, ...impl },
  }));
  const session = createSearchSession({ apiKeyId: 'test', getBackend, repo });
  return { repo, session, getBackend };
};

const hit: SearchHit = {
  title: 'Guide',
  url: 'https://example.com/guide',
  content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two'.repeat(900) }],
  publishedAt: '2026-04-01',
};

test('preserves query IDs, source blocks, repeated searches, empty hits and failures across out-of-order completion', async () => {
  const first = Promise.withResolvers<void>();
  const completion: number[] = [];
  const { repo, session } = sessionFor({
    search: async request => {
      if (request.recencyDays === 1) await first.promise;
      completion.push(request.recencyDays!);
      if (request.recencyDays === 3) first.resolve();
      if (request.recencyDays === 2) return { type: 'ok', results: [] };
      if (request.recencyDays === 3) return { type: 'error', errorCode: 'too_many_requests', message: 'slow down' };
      return { type: 'ok', results: [hit] };
    },
  });
  const { outcomes } = await session.execute({
    operations: [1, 2, 3, 4].map(recencyDays => ({
      kind: 'search', id: recencyDays * 10, query: 'same', recencyDays,
    } as const)),
  }, new AbortController().signal);
  expect(completion.indexOf(3)).toBeLessThan(completion.indexOf(1));
  expect(outcomes).toEqual([
    { operationId: 10, status: 'ok', value: { kind: 'search', hits: [hit] } },
    { operationId: 20, status: 'ok', value: { kind: 'search', hits: [] } },
    { operationId: 30, status: 'failed', scope: 'operation', error: { code: 'too_many_requests', message: 'slow down' } },
    { operationId: 40, status: 'ok', value: { kind: 'search', hits: [hit] } },
  ]);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 4 }]);
});

test('distinguishes unsatisfiable filters and blocked URLs from empty results without billing', async () => {
  const { repo, session, getBackend } = sessionFor({});
  const { outcomes } = await session.execute({
    operations: [
      { kind: 'search', id: 10, query: 'x', domains: ['other.test'] },
      { kind: 'open', id: 20, url: 'https://blocked.example.com/' },
      { kind: 'find', id: 30, url: 'https://unrelated.test/', pattern: 'x' },
    ],
    filters: { allowedDomains: ['example.com'], blockedDomains: ['blocked.example.com'] },
  }, new AbortController().signal);
  expect(outcomes).toEqual([
    { operationId: 10, status: 'skipped', reason: 'empty-domain-intersection' },
    { operationId: 20, status: 'skipped', reason: 'blocked-url' },
    { operationId: 30, status: 'skipped', reason: 'blocked-url' },
  ]);
  expect(await repo.webSearchUsage.listAll()).toEqual([]);
  expect(getBackend).not.toHaveBeenCalled();
});

test('blocked pages skip backend resolution, even in a mixed request with an unavailable search backend', async () => {
  const getBackend = vi.fn(async () => ({ type: 'disabled' as const }));
  const session = createSearchSession({ getBackend, repo: new InMemoryRepo(), apiKeyId: 'test' });
  const signal = new AbortController().signal;
  const open = { kind: 'open', id: 2, url: 'https://blocked.test/' } as const;
  const filters = { blockedDomains: ['blocked.test'] };
  const blocked = { operationId: 2, status: 'skipped', reason: 'blocked-url' };
  expect((await session.execute({ operations: [open], filters }, signal)).outcomes).toEqual([blocked]);
  expect(getBackend).not.toHaveBeenCalled();

  const mixed = await session.execute({
    operations: [
      { kind: 'search', id: 1, query: 'Floway' },
      open,
      { kind: 'find', id: 3, url: 'https://example.com/', pattern: 'hello' },
    ],
    filters,
  }, signal);
  expect(mixed.outcomes).toMatchObject([
    { operationId: 1, status: 'failed', scope: 'configuration' },
    blocked,
    { operationId: 3, status: 'failed', scope: 'configuration' },
  ]);
  expect(getBackend).toHaveBeenCalled();
});

test('query operations use their declared kind and ignore page-only limits', async () => {
  const { session } = sessionFor({
    search: async () => ({ type: 'ok', results: [hit], images: [] }),
    searchImages: async () => ({ type: 'ok', images: [] }),
  });
  const operations = [{ kind: 'search', id: 0, query: 'docs' }, { kind: 'image-search', id: 1, query: 'docs' }] as const;
  for (const limits of [{}, { maxPageBytes: 0 }]) {
    const result = await session.execute({ operations, limits }, new AbortController().signal);
    expect(result.outcomes).toMatchObject([
      { operationId: 0, value: { kind: 'search', hits: [hit] } },
      { operationId: 1, value: { kind: 'image-search', images: [] } },
    ]);
  }
});

test('checks redirect targets on fetch and cache hits for both open and find', async () => {
  const url = 'https://docs.example.test/';
  const fetchPage = vi.fn(async () => ({
    type: 'ok' as const,
    pages: [{ url: 'https://other.test/', content: 'needle', truncated: false, fullContentBytes: 6 }],
    failures: [],
  }));
  const { repo, session } = sessionFor({ fetchPage });
  const signal = new AbortController().signal;
  const operations = [{ kind: 'open', id: 0, url }, { kind: 'find', id: 1, url, pattern: 'needle' }] as const;
  const skipped = operations.map(op => ({ operationId: op.id, status: 'skipped', reason: 'blocked-url' }));
  const first = await session.execute({ operations, filters: { allowedDomains: ['example.test'] } }, signal);
  expect(first.outcomes).toEqual(skipped);
  const allowed = await session.execute({ operations }, signal);
  expect(allowed.outcomes).toMatchObject([{ status: 'ok' }, { value: { result: { matches: [{ matched: 'needle' }] } } }]);
  const cached = await session.execute({ operations, filters: { blockedDomains: ['other.test'] } }, signal);
  expect(cached.outcomes).toEqual(skipped);
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ action: 'fetch_page', requests: 2 }]);
});

test('reports the actual UTF-8 search coverage and isolates cached pages by session and byte limit', async () => {
  const url = 'https://example.com/truncated';
  const text = `${'a'.repeat(10_239)}🍏 NEEDLE`;
  const fetch = vi.fn(async () => Response.json({ results: [{ url, raw_content: text }] }));
  const { repo, session, getBackend } = sessionFor(createTavilyWebSearchBackend('test', { fetch }));
  const signal = new AbortController().signal;
  const open = { kind: 'open', id: 5, url } as const;
  const find = { kind: 'find', id: 8, url, pattern: 'needle' } as const;
  const batch = await session.execute({ operations: [open, find] }, signal);
  expect(batch.outcomes).toMatchObject([
    { operationId: 5, value: { kind: 'open', page: { truncated: true, fullContentBytes: 10_250 } } },
    { operationId: 8, value: { kind: 'find', result: { matches: [], truncated: true, searchedBytes: 10_239, fullContentBytes: 10_250 } } },
  ]);
  await session.execute({ operations: [find] }, signal);
  const blocked = await session.execute({ operations: [open], filters: { blockedDomains: ['example.com'] } }, signal);
  expect(blocked.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'blocked-url' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(getBackend).toHaveBeenCalledTimes(1);
  const expanded = await session.execute({ operations: [find], limits: { maxPageBytes: 65_536 } }, signal);
  expect(expanded.outcomes[0]).toMatchObject({
    value: { result: { truncated: false, searchedBytes: 10_250, matches: [{ matched: 'NEEDLE' }] } },
  });
  const second = createSearchSession({ apiKeyId: 'another', getBackend, repo });
  await second.execute({ operations: [open] }, signal);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await repo.webSearchUsage.listAll()).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'fetch_page', keyId: 'test', requests: 2 }),
    expect.objectContaining({ action: 'fetch_page', keyId: 'another', requests: 1 }),
  ]));
});

test.each([
  { name: 'jina', factory: createJinaWebSearchBackend },
  { name: 'microsoft-web-iq', factory: createMicrosoftWebIqWebSearchBackend },
] as const)('$name retains both URL identities across multiple redirects', async ({ name, factory }) => {
  const urls = ['https://one.test/', 'https://two.test/'];
  const { session, repo } = sessionFor(factory('test', {
    fetch: async (_input, options) => {
      const { url } = JSON.parse(String(options?.body)) as { url: string };
      const page = { url: `${url}final`, content: `body ${url}` };
      return Response.json(name === 'jina' ? { code: 200, data: page } : page);
    },
  }), name);
  const { outcomes } = await session.execute({
    operations: urls.map((url, id) => ({ kind: 'open', id, url } as const)),
  }, new AbortController().signal);
  expect(outcomes).toMatchObject(urls.map((url, operationId) => ({
    operationId, status: 'ok', value: { page: { requestedUrl: url, returnedUrl: `${url}final`, content: `body ${url}` } },
  })));
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ backend: name, action: 'fetch_page', requests: 2 }]);
});

test('Web IQ uses its index without live crawl for restricted pages and keeps live results separate', async () => {
  const url = 'https://example.com/';
  const calls: unknown[] = [];
  const { session } = sessionFor(createMicrosoftWebIqWebSearchBackend('test', {
    fetch: async (_input, options) => {
      calls.push(JSON.parse(String(options?.body)));
      return Response.json({ url, content: 'needle' });
    },
  }), 'microsoft-web-iq');
  const operations = [{ kind: 'find', id: 0, url, pattern: 'needle' }] as const;
  for (const access of ['live', 'indexed', 'indexed']) {
    const result = await session.execute({ operations, filters: { access } }, new AbortController().signal);
    expect(result.outcomes[0]).toMatchObject({ status: 'ok', value: { result: { matches: [{ matched: 'needle' }] } } });
  }
  expect(calls).toMatchObject([{ liveCrawl: 'fallback', renderDynamicPages: true }, { liveCrawl: 'none' }]);
  expect(calls[1]).not.toHaveProperty('renderDynamicPages');
});

test('rejects duplicate IDs and pre-cancelled work before resolving the backend', async () => {
  const { session, getBackend, repo } = sessionFor({});
  const controller = new AbortController();
  const query = { kind: 'search', id: 0, query: 'Floway' } as const;
  await expect(session.execute({ operations: [query, query] }, controller.signal)).rejects.toThrow('Duplicate search operation ID');
  controller.abort(new Error('disconnected'));
  await expect(session.execute({ operations: [query] }, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(getBackend).not.toHaveBeenCalled();
  expect(await repo.webSearchUsage.listAll()).toEqual([]);
});

test('preserves HTTP status and distinguishes a failed fetch batch from web and image failures', async () => {
  const calls: string[] = [];
  const { repo, session } = sessionFor(createTavilyWebSearchBackend('test', {
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const { include_images } = JSON.parse(String(init?.body)) as { include_images?: boolean };
      calls.push(path);
      const status = path === '/extract' ? 403 : include_images ? 413 : 429;
      return Response.json({ message: `denied ${status}` }, { status });
    },
  }));
  const url = 'https://example.com/';
  const { outcomes } = await session.execute({
    operations: [
      { kind: 'search', id: 2, query: 'Floway' },
      { kind: 'image-search', id: 4, query: 'Floway' },
      { kind: 'open', id: 6, url },
      { kind: 'find', id: 8, url, pattern: 'Floway' },
    ],
  }, new AbortController().signal);
  expect(calls.toSorted()).toEqual(['/extract', '/search', '/search']);
  expect(outcomes).toEqual([
    { operationId: 2, status: 'failed', scope: 'operation', error: { code: 'too_many_requests', upstreamStatus: 429, message: 'denied 429' } },
    { operationId: 4, status: 'failed', scope: 'operation', error: { code: 'request_too_large', upstreamStatus: 413, message: 'denied 413' } },
    { operationId: 6, status: 'failed', scope: 'batch', error: { code: 'unavailable', upstreamStatus: 403, message: 'denied 403' } },
    { operationId: 8, status: 'failed', scope: 'batch', error: { code: 'unavailable', upstreamStatus: 403, message: 'denied 403' } },
  ]);
  expect(await repo.webSearchUsage.listAll()).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'search', requests: 2 }),
    expect.objectContaining({ action: 'fetch_page', requests: 1 }),
  ]));
});

test('keeps successful, HTTP-failed and transport-failed pages separate in a fan-out batch', async () => {
  const urls = ['https://ok.test', 'https://missing.test', 'https://timeout.test'];
  const { session } = sessionFor(createJinaWebSearchBackend('test', {
    fetch: async (_input, options) => {
      const { url } = JSON.parse(String(options?.body)) as { url: string };
      if (url === urls[0]) return Response.json({ code: 200, data: { url, content: 'body' } });
      if (url === urls[1]) return Response.json({ message: 'not found' }, { status: 404 });
      throw new DOMException('provider timeout', 'AbortError');
    },
  }), 'jina');
  const result = await session.execute({
    operations: urls.map((url, id) => ({ id, kind: 'open', url } as const)),
  }, new AbortController().signal);
  expect(result.outcomes[0]).toMatchObject({ status: 'ok', value: { page: { content: 'body' } } });
  expect(result.outcomes[1]).toMatchObject({ status: 'failed', scope: 'operation', error: { upstreamStatus: 404, message: 'not found' } });
  expect(result.outcomes[2]).toEqual({
    operationId: 2, status: 'failed', scope: 'operation', error: { code: 'unavailable', message: 'provider timeout' },
  });
});

test.each([
  { name: 'jina', factory: createJinaWebSearchBackend },
  { name: 'microsoft-web-iq', factory: createMicrosoftWebIqWebSearchBackend },
  { name: 'tavily', factory: createTavilyWebSearchBackend },
] as const)('$name keeps cancellation distinct from a provider timeout and records attempted calls', async ({ name, factory }) => {
  const controller = new AbortController();
  const reason = new Error('cancelled by caller');
  const timeout = new DOMException('provider timeout', 'AbortError');
  const signals: (AbortSignal | null | undefined)[] = [];
  const { session, repo } = sessionFor(factory('test', {
    fetch: async (_input, options) => {
      signals.push(options?.signal);
      if (signals.length === 1) throw timeout;
      controller.abort(reason);
      throw reason;
    },
  }), name);
  const operations = [{ kind: 'search', id: 12, query: 'Floway' }] as const;
  const failure = await session.execute({ operations }, controller.signal);
  expect(failure.outcomes).toMatchObject([{ status: 'failed', error: { message: 'provider timeout' } }]);
  await expect(session.execute({ operations }, controller.signal)).rejects.toBe(reason);
  expect(signals).toHaveLength(2);
  for (const signal of signals) expect(signal).toBe(controller.signal);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ backend: name, action: 'search', requests: 2 }]);
});
