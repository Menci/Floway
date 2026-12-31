import { expect, test, vi } from 'vitest';

import { createDeepSeekWebSearchBackend } from '../../src/backends/deepseek.ts';
import { createJinaWebSearchBackend } from '../../src/backends/jina.ts';
import { createMicrosoftWebIqWebSearchBackend } from '../../src/backends/microsoft-web-iq.ts';
import { createTavilyWebSearchBackend } from '../../src/backends/tavily.ts';
import { createSearchSession } from '../../src/execution/session.ts';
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

test('keeps repeated query results in request order despite out-of-order completion', async () => {
  const first = Promise.withResolvers<void>();
  const hit = {
    title: 'Guide', url: 'https://example.com/', pageAge: '2026-04-01',
    content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two'.repeat(900) }],
  } as const;
  const { session, repo } = sessionFor({
    search: async ({ recencyDays }) => {
      if (recencyDays === 1) {
        await first.promise;
        return { type: 'ok', results: [hit] };
      }
      if (recencyDays === 2) return { type: 'ok', results: [] };
      first.resolve();
      return { type: 'error', error: { code: 'too_many_requests' } };
    },
    searchImages: async () => ({ type: 'ok', images: [] }),
  });
  const { outcomes } = await session.execute({
    operations: [
      ...[1, 2, 3].map(recencyDays => ({ kind: 'search', id: recencyDays * 10, query: 'same', recencyDays } as const)),
      { kind: 'image-search', id: 40, query: 'same' },
    ],
    limits: { maxPageBytes: 0 }, // No page operations in this batch.
  }, new AbortController().signal);
  expect(outcomes).toEqual([
    { operationId: 10, status: 'ok', value: { kind: 'search', hits: [hit] } },
    { operationId: 20, status: 'ok', value: { kind: 'search', hits: [] } },
    { operationId: 30, status: 'failed', scope: 'operation', error: { code: 'too_many_requests' } },
    { operationId: 40, status: 'ok', value: { kind: 'image-search', images: [] } },
  ]);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 4 }]);
});

test('filters operations before consulting the backend even when other operations need it', async () => {
  const repo = new InMemoryRepo();
  const getBackend = vi.fn(async () => ({ type: 'disabled' as const }));
  const session = createSearchSession({ getBackend, repo, apiKeyId: 'test' });
  const signal = new AbortController().signal;
  const filters = { allowedDomains: ['example.com'], blockedDomains: ['blocked.example.com'] };
  const blocked = { kind: 'open', id: 2, url: 'https://blocked.example.com/' } as const;
  const skip = { operationId: 2, status: 'skipped' };
  const filtered = await session.execute({
    filters,
    operations: [
      { kind: 'search', id: 1, query: 'x', domains: ['other.test'] },
      blocked,
      { kind: 'find', id: 3, url: 'https://unrelated.test/', pattern: 'x' },
    ],
  }, signal);
  expect(filtered.outcomes).toEqual([
    { operationId: 1, status: 'skipped' },
    skip,
    { operationId: 3, status: 'skipped' },
  ]);
  const emptyAllow = await session.execute({
    filters: { allowedDomains: [] },
    operations: [
      { kind: 'search', id: 1, query: 'x' },
      { kind: 'image-search', id: 2, query: 'x' },
      { kind: 'open', id: 3, url: 'https://example.com/' },
      { kind: 'find', id: 4, url: 'https://example.com/', pattern: 'x' },
    ],
  }, signal);
  expect(emptyAllow.outcomes).toEqual([1, 2, 3, 4].map(operationId => ({ operationId, status: 'skipped' })));
  expect(getBackend).not.toHaveBeenCalled();
  const mixed = await session.execute({
    filters,
    operations: [
      { kind: 'search', id: 1, query: 'Floway' },
      blocked,
      { kind: 'find', id: 3, url: 'https://example.com/', pattern: 'hello' },
    ],
  }, signal);
  expect(mixed.outcomes).toMatchObject([
    { operationId: 1, status: 'failed', scope: 'configuration' },
    skip,
    { operationId: 3, status: 'failed', scope: 'configuration' },
  ]);
  expect(await repo.webSearchUsage.listAll()).toEqual([]);
});

test('narrows domain hints and filters hits independently for each query in a batch', async () => {
  const hints: (readonly string[] | undefined)[] = [];
  const urls = [
    'https://docs.example.com/a', 'https://docs.other.test/b', 'https://same.test/c',
    'https://example.com/d', 'https://bad.docs.example.com/e', 'https://unrelated.test/f',
  ];
  const { session, repo } = sessionFor({
    search: async request => {
      hints.push(request.allowedDomains);
      return { type: 'ok', results: urls.map(url => ({ title: url, url, content: [] })) };
    },
  });
  const { outcomes } = await session.execute({
    operations: [
      { kind: 'search', id: 1, query: 'docs', domains: ['docs.example.com', 'other.test', 'SAME.test'] },
      { kind: 'search', id: 2, query: 'elsewhere', domains: ['notexample.com'] },
      { kind: 'search', id: 3, query: 'all allowed sites' },
    ],
    filters: { allowedDomains: ['Example.COM', 'docs.other.test', 'same.test'], blockedDomains: ['bad.docs.example.com'] },
  }, new AbortController().signal);
  expect(hints.map(list => list?.toSorted())).toEqual([
    ['docs.example.com', 'docs.other.test', 'same.test'],
    ['docs.other.test', 'example.com', 'same.test'],
  ]);
  expect(outcomes).toMatchObject([
    { status: 'ok', value: { hits: urls.slice(0, 3).map(url => ({ url })) } },
    { status: 'skipped' },
    { status: 'ok', value: { hits: urls.slice(0, 4).map(url => ({ url })) } },
  ]);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ requests: 2 }]);
});

test('treats an empty block-list as unrestricted and enforces path segment boundaries', async () => {
  const urls = [
    'https://example.com/docs',
    'https://example.com/docs/guide',
    'https://example.com/docs-evil/secret',
    'https://example.com/a/byz/b',
    'https://example.com/a/x/byz',
    'https://example.com/%e6%96%87%e6%a1%a3/指南',
    'https://example.com/文档库',
    'https://example.com/%64ocs',
    'https://example.com/docs/%70rivate',
    'https://example.com/docs%2Fguide',
    'https://example.com/docs/%2a',
  ];
  const seenBlocked: (readonly string[] | undefined)[] = [];
  const { session } = sessionFor({
    search: async request => {
      seenBlocked.push(request.blockedDomains);
      return { type: 'ok', results: urls.map(url => ({ title: url, url, content: [] })) };
    },
  });
  const signal = new AbortController().signal;
  const unrestricted = await session.execute({
    operations: [{ kind: 'search', id: 1, query: 'all' }],
    filters: { blockedDomains: [] },
  }, signal);
  expect(unrestricted.outcomes).toMatchObject([{ status: 'ok', value: { hits: urls.map(url => ({ url })) } }]);
  const scoped = await session.execute({
    operations: [{ kind: 'search', id: 2, query: 'docs' }],
    filters: {
      allowedDomains: ['example.com/docs', 'example.com/a/*/b', 'example.com/文档'],
      blockedDomains: ['example.com/docs/private', 'example.com/docs/%2A'],
    },
  }, signal);
  expect(seenBlocked).toEqual([undefined, undefined]);
  expect(scoped.outcomes).toMatchObject([{
    status: 'ok',
    value: {
      hits: [
        { url: 'https://example.com/docs' },
        { url: 'https://example.com/docs/guide' },
        { url: 'https://example.com/a/byz/b' },
        { url: 'https://example.com/%e6%96%87%e6%a1%a3/指南' },
        { url: 'https://example.com/%64ocs' },
      ],
    },
  }]);
});

test('Web IQ filters redirected hits by destination without treating a click path as the source path', async () => {
  const url = 'https://relay.test/click/1';
  const result = { title: 'Guide', url, clickUrl: url, domain: 'Docs.Example.com' };
  const { session } = sessionFor(createMicrosoftWebIqWebSearchBackend('test', {
    fetch: async () => Response.json({
      webResults: [result, { ...result, domain: null }],
      imageResults: [result, { ...result, hostPageUrl: 'https://outside.test/' }],
    }),
  }), 'microsoft-web-iq');
  const operations = [
    { kind: 'search', id: 1, query: 'docs' },
    { kind: 'image-search', id: 2, query: 'docs', domains: ['docs.example.com'] },
  ] as const;
  const signal = new AbortController().signal;
  const allowed = await session.execute({ operations, filters: { allowedDomains: ['example.com/*'] } }, signal);
  expect(allowed.outcomes).toMatchObject([{ value: { hits: [{ url }] } }, { value: { images: [{ imageUrl: url }] } }]);
  for (const filters of [{ blockedDomains: ['example.com'] }, { allowedDomains: ['example.com/click'] }]) {
    const blocked = await session.execute({ operations, filters }, signal);
    expect(blocked.outcomes).toMatchObject([{ value: { hits: [] } }, { value: { images: [] } }]);
  }
});

test.each([
  { name: 'tavily', factory: createTavilyWebSearchBackend, field: 'max_results', cap: 20 },
  { name: 'microsoft-web-iq', factory: createMicrosoftWebIqWebSearchBackend, field: 'maxResults', cap: 30 },
  { name: 'deepseek', factory: createDeepSeekWebSearchBackend, field: 'count', cap: 50 },
] as const)('$name caps both the image request and an oversized response', async ({ name, factory, field, cap }) => {
  const requests: unknown[] = [];
  const images = Array.from({ length: cap + 1 }, (_, i) => ({ url: `https://example.com/${i}.jpg` }));
  const { session } = sessionFor(factory('test', {
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (name === 'deepseek') {
        return Response.json({
          type: 'text_to_image',
          results: images.map(({ url }) => ({ url: 'https://example.com/', title: 'Gallery', image: { originurl: url } })),
        });
      }
      return Response.json({ results: [], images, imageResults: images });
    },
  }), name);
  const { outcomes } = await session.execute({
    operations: [{ kind: 'image-search', id: 0, query: 'photo' }],
    limits: { maxResults: images.length },
  }, new AbortController().signal);
  expect(requests).toMatchObject([{ [field]: cap }]);
  expect(outcomes).toMatchObject([{ status: 'ok', value: { kind: 'image-search', images: expect.any(Array) } }]);
  expect(outcomes[0]).toHaveProperty('value.images.length', cap);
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
  const skipped = operations.map(op => ({ operationId: op.id, status: 'skipped' }));
  const first = await session.execute({ operations, filters: { allowedDomains: ['example.test'] } }, signal);
  expect(first.outcomes).toEqual(skipped);
  const allowed = await session.execute({ operations }, signal);
  expect(allowed.outcomes).toMatchObject([{ status: 'ok' }, { value: { matches: [{ matched: 'needle' }] } }]);
  for (const domain of ['example.test', 'other.test']) {
    const cached = await session.execute({ operations, filters: { blockedDomains: [domain] } }, signal);
    expect(cached.outcomes).toEqual(skipped);
  }
  expect(fetchPage).toHaveBeenCalledTimes(2);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ action: 'fetch_page', requests: 2 }]);
});

test('DeepSeek rejects index-only queries and restricted reads even after an unrestricted fetch', async () => {
  const fetch = vi.fn(async () => Response.json({ title: 'Guide', content: 'body' }));
  const { session, repo } = sessionFor(createDeepSeekWebSearchBackend('test', { fetch }), 'deepseek');
  const signal = new AbortController().signal;
  const page = { kind: 'open', id: 1, url: 'https://example.com/' } as const;
  const first = await session.execute({ operations: [page] }, signal);
  expect(first.outcomes[0]).toMatchObject({ status: 'ok' });
  const restricted = await session.execute({ operations: [page], filters: { allowedDomains: ['example.com'] } }, signal);
  const indexed = await session.execute({ operations: [{ kind: 'search', id: 2, query: 'guide' }], filters: { indexOnly: true } }, signal);
  for (const result of [restricted, indexed]) {
    expect(result.outcomes[0]).toMatchObject({ status: 'failed', error: { code: 'unavailable' } });
  }
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ backend: 'deepseek', action: 'fetch_page', requests: 1 }]);
});

test('find scans the truncated UTF-8 prefix and refetches for a larger byte limit', async () => {
  const url = 'https://example.com/truncated';
  const fetch = async () => Response.json({ results: [{ url, raw_content: 'a🍏 NEEDLE' }] });
  const { session } = sessionFor(createTavilyWebSearchBackend('test', { fetch }));
  const signal = new AbortController().signal;
  const operations = [{ kind: 'find', id: 1, url, pattern: 'needle' }] as const;
  const clipped = await session.execute({ operations, limits: { maxPageBytes: 3 } }, signal);
  expect(clipped.outcomes[0]).toMatchObject({ value: { matches: [] } });
  const full = await session.execute({ operations }, signal);
  expect(full.outcomes[0]).toMatchObject({ value: { matches: [{ matched: 'NEEDLE' }] } });
  await expect(session.execute({ operations, limits: { maxPageBytes: 0 } }, signal)).rejects.toThrow(RangeError);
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
  for (const indexOnly of [false, true, true]) {
    const result = await session.execute({ operations, filters: { indexOnly } }, new AbortController().signal);
    expect(result.outcomes[0]).toMatchObject({ status: 'ok', value: { matches: [{ matched: 'needle' }] } });
  }
  expect(calls).toMatchObject([{ liveCrawl: 'fallback', renderDynamicPages: true }, { liveCrawl: 'none' }]);
  expect(calls[1]).not.toHaveProperty('renderDynamicPages');
});

test('rejects pre-cancelled work before resolving the backend', async () => {
  const { session, getBackend, repo } = sessionFor({});
  const controller = new AbortController();
  const query = { kind: 'search', id: 0, query: 'Floway' } as const;
  controller.abort(new Error('disconnected'));
  await expect(session.execute({ operations: [query, { ...query, id: 1, kind: 'image-search' }] }, controller.signal))
    .rejects.toBe(controller.signal.reason);
  expect(getBackend).not.toHaveBeenCalled();
  expect(await repo.webSearchUsage.listAll()).toEqual([]);
});

test('distinguishes a failed fetch batch from web and image failures', async () => {
  const { repo, session } = sessionFor(createTavilyWebSearchBackend('test', {
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const { include_images } = JSON.parse(String(init?.body)) as { include_images?: boolean };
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
  expect(outcomes).toEqual([
    { operationId: 2, status: 'failed', scope: 'operation', error: { code: 'too_many_requests', message: 'denied 429' } },
    { operationId: 4, status: 'failed', scope: 'operation', error: { code: 'request_too_large', message: 'denied 413' } },
    { operationId: 6, status: 'failed', scope: 'batch', error: { code: 'unavailable', message: 'denied 403' } },
    { operationId: 8, status: 'failed', scope: 'batch', error: { code: 'unavailable', message: 'denied 403' } },
  ]);
  expect(await repo.webSearchUsage.listAll()).toEqual(expect.arrayContaining([
    expect.objectContaining({ action: 'search', requests: 2 }),
    expect.objectContaining({ action: 'fetch_page', requests: 1 }),
  ]));
});

const providers = [
  { name: 'deepseek', factory: createDeepSeekWebSearchBackend },
  { name: 'jina', factory: createJinaWebSearchBackend },
  { name: 'microsoft-web-iq', factory: createMicrosoftWebIqWebSearchBackend },
  { name: 'tavily', factory: createTavilyWebSearchBackend },
] as const;
const cancellations = providers.flatMap(backend => (['search', 'image-search'] as const).map(kind => ({ ...backend, kind })));

test.each(cancellations)('$name distinguishes $kind cancellation from provider timeouts and meters both', async ({ name, factory, kind }) => {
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
  const operations = [{ kind, id: 12, query: 'Floway' }];
  const failure = await session.execute({ operations }, controller.signal);
  expect(failure.outcomes).toMatchObject([{ status: 'failed', error: { message: 'provider timeout' } }]);
  await expect(session.execute({ operations }, controller.signal)).rejects.toBe(reason);
  expect(signals).toHaveLength(2);
  for (const signal of signals) expect(signal).toBe(controller.signal);
  expect(await repo.webSearchUsage.listAll()).toMatchObject([{ backend: name, action: 'search', requests: 2 }]);
});
