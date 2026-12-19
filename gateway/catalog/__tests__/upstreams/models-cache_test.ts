import { expect, test, vi } from 'vitest';

import { refreshModels, refreshModelsExplicit } from '../../src/upstreams/models-refresh.ts';
import type { StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord, mockModelsResponse, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { fetchUpstreamModels, UpstreamModelsUnavailableError } from '@floway-dev/upstream';
import { createMockUpstreamRegistration, stubUpstreamModel, withMockUpstreamRegistrations } from '@floway-dev/upstream/testing';

const targetFor = (record: StoredUpstreamRecord) => ({ upstreamId: record.id, version: record.version });

const setupMockUpstream = async () => {
  const { repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord());
  const record = await repo.upstreams.getById('up_mock');
  if (record === null) throw new Error('mock upstream missing');
  return { repo, record };
};

test('a config edit during discovery returns its models without publishing the old catalog', async () => {
  const { repo, record } = await setupMockUpstream();
  let release: ((response: Response) => void) | undefined;
  await withMockedFetch(
    () => new Promise<Response>(resolve => { release = resolve; }),
    async () => {
      const pending = refreshModelsExplicit(targetFor(record), 'TEST');
      await vi.waitFor(() => expect(release).toBeDefined());
      const current = await repo.upstreams.getById(record.id);
      if (current === null) throw new Error('upstream disappeared');
      await repo.upstreams.replace({
        previous: current,
        upstream: { ...current, config: { ...current.config as Record<string, unknown>, baseUrl: 'https://next.example.com' } },
      });
      release!(jsonResponse(mockModelsResponse([{ id: 'old-model' }])));
      await expect(pending).resolves.toMatchObject({ kind: 'discovered', publication: 'lost-race', entries: [{ source: 'auto', model: expect.objectContaining({ upstreamModelId: 'old-model' }) }] });
    },
  );
  expect((await repo.upstreams.getById(record.id))?.modelsCache).toEqual({ revision: null, fetchedAt: null, lastError: null });
  expect(await repo.upstreamModels.listByUpstream(record.id)).toEqual([]);
});

test('background refreshes honor backoff and explicit refreshes bypass it', async () => {
  const { record } = await setupMockUpstream();
  const fetch = vi.fn(() => new Response('unavailable', { status: 503 }));

  await withMockedFetch(fetch, async () => {
    const target = targetFor(record);
    await expect(refreshModels(target, 'TEST'))
      .rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
    await expect(refreshModels(target, 'TEST'))
      .resolves.toEqual({ kind: 'backoff' });
    await expect(refreshModelsExplicit(target, 'TEST'))
      .rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
  });

  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  { name: 'JSON-escaped', apiKey: 'a"b' },
  { name: 'long', apiKey: 'x'.repeat(15_300) },
])('a model-list error redacts the echoed $name credential', async ({ apiKey }) => {
  const { repo, record } = await setupMockUpstream();
  const configured = await repo.upstreams.replace({
    previous: record,
    upstream: { ...record, config: { ...record.config as Record<string, unknown>, apiKey } },
  });
  if (configured === null) throw new Error('credential update failed');
  await withMockedFetch(
    request => {
      const authorization = request.headers.get('authorization');
      const headers = new Headers({ 'content-type': 'application/json' });
      if (apiKey.length < 100) headers.set('x-error', authorization!);
      return new Response(JSON.stringify({ error: `rejected ${authorization}` }), {
        status: 401,
        headers,
      });
    },
    async () => {
      try {
        await refreshModelsExplicit(targetFor(configured), 'TEST');
        throw new Error('refresh unexpectedly succeeded');
      } catch (error) {
        expect(error).toBeInstanceOf(UpstreamModelsUnavailableError);
        const response = (error as UpstreamModelsUnavailableError).displayResponse;
        expect(JSON.stringify(response)).toContain('rejected [REDACTED]');
        expect(JSON.stringify(response)).not.toContain(apiKey);
        expect(JSON.stringify(response)).not.toContain(JSON.stringify(apiKey).slice(1, -1));
        if (apiKey.length > 100) expect(JSON.stringify(response)).not.toContain(apiKey.slice(0, 100));
      }
    },
  );
  const message = (await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message;
  expect(message).toContain('rejected [REDACTED]');
  expect(message).not.toContain(apiKey);
  expect(message).not.toContain(JSON.stringify(apiKey).slice(1, -1));
  if (apiKey.length > 100) expect(message).not.toContain(apiKey.slice(0, 100));
});

test('a model-list error redacts an echoed x-goog-api-key credential', async () => {
  const { repo, record } = await setupMockUpstream();
  const apiKey = 'AIza-secret-mock-key';
  const configured = await repo.upstreams.replace({
    previous: record,
    upstream: {
      ...record,
      config: { ...record.config as Record<string, unknown>, apiKey },
    },
  });
  if (configured === null) throw new Error('credential update failed');

  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'custom',
      getModels: async (upstream, { fetcher }) => {
        const cfg = upstream.config as { baseUrl: string; apiKey: string };
        await fetchUpstreamModels(
          () => fetcher(`${cfg.baseUrl}/v1beta/models`, { method: 'GET', headers: { 'x-goog-api-key': cfg.apiKey } }),
          () => null,
        );
        return [];
      },
    }),
  ], async () => {
    await withMockedFetch(
      request => {
        const googKey = request.headers.get('x-goog-api-key');
        return new Response(JSON.stringify({ error: `rejected ${googKey}` }), {
          status: 401,
          headers: { 'content-type': 'application/json', 'x-error': googKey! },
        });
      },
      async () => {
        try {
          await refreshModelsExplicit(targetFor(configured), 'TEST');
          throw new Error('refresh unexpectedly succeeded');
        } catch (error) {
          expect(error).toBeInstanceOf(UpstreamModelsUnavailableError);
          const response = (error as UpstreamModelsUnavailableError).displayResponse;
          expect(JSON.stringify(response)).toContain('rejected [REDACTED]');
          expect(JSON.stringify(response)).not.toContain(apiKey);
        }
      },
    );
  });

  const message = (await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message;
  expect(message).toContain('rejected [REDACTED]');
  expect(message).not.toContain(apiKey);
});

test('model discovery redacts an endpoint query credential', async () => {
  const parameter = 'X-Amz-Signature';
  const { repo, record } = await setupMockUpstream();
  const configured = await repo.upstreams.replace({
    previous: record,
    upstream: {
      ...record,
      config: {
        ...record.config as Record<string, unknown>,
        apiKey: '',
        modelsFetch: { enabled: true, endpoint: `/models?limit=1&monkey=banana&${parameter}=query-secret-42` },
      },
    },
  });
  if (configured === null) throw new Error('query-auth update failed');
  await withMockedFetch(
    request => {
      const query = new URL(request.url).searchParams;
      return new Response(JSON.stringify({ error: `HTTP 401 rejected ${query.get('monkey')} ${query.get(parameter)}` }), { status: 401 });
    },
    async () => {
      await expect(refreshModelsExplicit(targetFor(configured), 'TEST')).rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
    },
  );
  const message = (await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message;
  expect(message).toContain('HTTP 401 rejected banana [REDACTED]');
  expect(message).not.toContain('query-secret-42');
});

test('model discovery redacts userinfo from a URL construction failure', async () => {
  const { repo, record } = await setupMockUpstream();
  const configured = await repo.upstreams.replace({
    previous: record,
    upstream: { ...record, config: { ...record.config as Record<string, unknown>, baseUrl: 'https://user:secret@mock-upstream.example.com' } },
  });
  if (configured === null) throw new Error('userinfo update failed');
  await withMockedFetch(
    () => new Response('upstream unavailable', { status: 401 }),
    async () => {
      await expect(refreshModelsExplicit(targetFor(configured), 'TEST')).rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
    },
  );
  const message = (await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message;
  expect(message).not.toContain('secret');
  expect(message).not.toContain('user:secret');
});

test('OAuth token failure redacts a form-encoded refresh token echo', async () => {
  const { repo, record } = await setupMockUpstream();
  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'custom',
      getModels: async (upstream, { fetcher }) => {
        const cfg = upstream.config as { baseUrl: string };
        const response = await fetcher(`${cfg.baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'rt with spaces' }).toString(),
        });
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      },
    }),
  ], async () => {
    await withMockedFetch(
      async request => new Response(`denied ${await request.text()}`, { status: 503 }),
      async () => {
        await expect(refreshModelsExplicit(targetFor(record), 'TEST')).rejects.toThrow('refresh_token=[REDACTED]');
      },
    );
  });
  const message = (await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message;
  expect(message).toContain('refresh_token=[REDACTED]');
  expect(message).not.toContain('rt+with+spaces');
});

test('an empty projected catalog error preserves the saved model cache', async () => {
  const { repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_remote_strict',
    kind: 'copilot',
  }));
  const initial = (await repo.upstreams.getById('up_remote_strict'))!;

  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'copilot',
      catalogMode: 'remote',
      getModels: async (upstream, { fetcher }) => {
        const cfg = upstream.config as { baseUrl: string };
        const items = await fetchUpstreamModels<Array<{ id: string }>>(
          () => fetcher(`${cfg.baseUrl}/models`, { method: 'GET', headers: {} }),
          json => typeof json === 'object' && json !== null && Array.isArray((json as { data?: unknown }).data)
            ? (json as { data: Array<{ id: string }> }).data
            : null,
        );
        if (items.length === 0) throw new UpstreamModelsUnavailableError(null, new Error('Upstream returned no usable models'));
        return items.map(item => stubUpstreamModel({ id: item.id, upstreamModelId: item.id }));
      },
    }),
  ], async () => {
    await withMockedFetch(
      () => jsonResponse(mockModelsResponse([{ id: 'catalog-model' }])),
      async () => {
        await expect(refreshModelsExplicit(targetFor(initial), 'TEST')).resolves.toMatchObject({
          kind: 'discovered',
          publication: 'published',
        });
      },
    );

    const modelsBefore = await repo.upstreamModels.listByUpstream(initial.id);
    expect(modelsBefore).toHaveLength(1);
    const refreshed = (await repo.upstreams.getById(initial.id))!;

    await withMockedFetch(
      () => jsonResponse(mockModelsResponse([])),
      async () => {
        await expect(refreshModelsExplicit(targetFor(refreshed), 'TEST')).rejects.toBeInstanceOf(UpstreamModelsUnavailableError);
      },
    );

    const after = (await repo.upstreams.getById(initial.id))!.modelsCache;
    expect(await repo.upstreamModels.listByUpstream(initial.id)).toEqual(modelsBefore);
    expect(after.lastError).not.toBeNull();
  });
});

test('refreshes remote, hybrid, and local-manual catalog modes with matching entry sources', async () => {
  const { repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_remote',
    kind: 'copilot',
    config: { baseUrl: 'https://remote.example.com', apiKey: 'sk-r' },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_hybrid',
    kind: 'custom',
    config: { baseUrl: 'https://hybrid.example.com', apiKey: 'sk-h' },
  }), {
    manualModels: [{ upstreamModelId: 'manual-override', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
  });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_local',
    kind: 'azure',
    proxyFallbackList: [],
  }), {
    manualModels: [{ upstreamModelId: 'local-only', kind: 'generation', endpoints: { openaiChatCompletions: {} } }],
  });

  const fetch = vi.fn((request: Request) => {
    const hostname = new URL(request.url).hostname;
    if (hostname === 'remote.example.com') {
      return jsonResponse(mockModelsResponse([{ id: 'remote-model' }]));
    }
    if (hostname === 'hybrid.example.com') {
      return jsonResponse(mockModelsResponse([{ id: 'auto-model' }, { id: 'manual-override' }]));
    }
    throw new Error(`Unexpected network fetch ${request.url}`);
  });

  await withMockedFetch(fetch, async () => {
    for (const id of ['up_remote', 'up_hybrid', 'up_local']) {
      const stored = (await repo.upstreams.getById(id))!;
      await expect(refreshModelsExplicit(targetFor(stored), 'TEST')).resolves.toMatchObject({
        kind: 'discovered',
        publication: 'published',
      });
    }
  });

  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await repo.upstreamModels.listByUpstream('up_remote')).map(e => ({ id: e.model.id, source: e.source })))
    .toEqual([{ id: 'remote-model', source: 'auto' }]);
  expect((await repo.upstreamModels.listByUpstream('up_hybrid')).map(e => ({ id: e.model.id, source: e.source })))
    .toEqual([
      { id: 'auto-model', source: 'auto' },
      { id: 'manual-override', source: 'manual' },
    ]);
  expect((await repo.upstreamModels.listByUpstream('up_local')).map(e => ({ id: e.model.id, source: e.source })))
    .toEqual([{ id: 'local-only', source: 'manual' }]);
});

test('failure persistence retains the upstream error when recording also fails', async () => {
  const { repo, record } = await setupMockUpstream();
  vi.spyOn(repo.upstreams, 'recordModelsRefreshFailure').mockRejectedValue(new Error('storage unavailable'));

  await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    async () => {
      try {
        await refreshModels(targetFor(record), 'TEST');
        throw new Error('refresh unexpectedly succeeded');
      } catch (error) {
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual([
          expect.any(UpstreamModelsUnavailableError),
          expect.objectContaining({ message: 'storage unavailable' }),
        ]);
      }
    },
  );
});

test('publication failure is not recorded as an upstream failure', async () => {
  const { repo, record } = await setupMockUpstream();
  const storageError = new Error('publication unavailable');
  vi.spyOn(repo.upstreams, 'publishModelsRefresh').mockRejectedValue(storageError);
  const recordFailure = vi.spyOn(repo.upstreams, 'recordModelsRefreshFailure');

  await withMockedFetch(
    () => jsonResponse(mockModelsResponse([{ id: 'discovered' }])),
    async () => {
      await expect(refreshModelsExplicit(targetFor(record), 'TEST')).rejects.toBe(storageError);
    },
  );
  expect(recordFailure).not.toHaveBeenCalled();
  expect((await repo.upstreams.getById(record.id))?.modelsCache).toEqual({ revision: null, fetchedAt: null, lastError: null });
});

test('a changed config fences an old execution target before fetching', async () => {
  const { repo, record } = await setupMockUpstream();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    config: { ...record.config as Record<string, unknown>, apiKey: 'changed' },
  }));
  const fetch = vi.fn(() => jsonResponse(mockModelsResponse([])));

  await withMockedFetch(fetch, async () => {
    await expect(refreshModelsExplicit(targetFor(record), 'TEST'))
      .resolves.toEqual({ kind: 'superseded' });
  });
  expect(fetch).not.toHaveBeenCalled();
});
