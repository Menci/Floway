import { test, vi } from 'vitest';

import {
  buildMockUpstreamRecord,
  MOCKED_FETCH_EGRESS,
  mockModelsResponse,
  requestApp,
  setupAppTest,
} from '../test-utils/app.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import type { StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import { seedModelsCache, saveUpstreamForTest, TEST_PROXY_DIAL_BACKOFF_POLICY } from '@floway-dev/gateway-repo/testing';
import { flushBackground } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  upstreamRegistry,
  UpstreamPluginDependencyUnavailableError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

type JsonObject = Record<string, any>;

const mockConfig = {
  baseUrl: 'https://mock-upstream.example.com',
  apiKey: 'sk-test',
  endpoints: { openaiChatCompletions: {} },
};

const createBody = (overrides: Record<string, unknown> = {}) => ({
  kind: 'custom',
  name: 'Test upstream',
  hue: 210,
  config: mockConfig,
  option_overrides: {},
  proxy_fallback_list: MOCKED_FETCH_EGRESS,
  ...overrides,
});

const authed = (adminSession: string, body?: unknown): RequestInit => ({
  method: body === undefined ? 'GET' : 'POST',
  headers: {
    'content-type': 'application/json',
    'x-floway-session': adminSession,
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const getRecord = async (
  repo: { upstreams: { getById: (id: string) => Promise<StoredUpstreamRecord | null> } },
  id: string,
): Promise<StoredUpstreamRecord> => {
  const record = await repo.upstreams.getById(id);
  if (!record) throw new Error(`Expected upstream ${id} to exist`);
  return record;
};

test('POST /api/upstreams creates upstreams and redacts secrets', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });

  const resp = await requestApp('/api/upstreams', authed(adminSession, createBody({
    option_overrides: { openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false' },
  })));

  assertEquals(resp.status, 201);
  const created = (await resp.json()) as JsonObject;
  assertEquals(created.kind, 'custom');
  assertEquals(created.config.apiKey, undefined);
  assertEquals(created.config.apiKeySet, true);
  assertEquals(created.config.baseUrl, 'https://mock-upstream.example.com');
  assertEquals(created.option_overrides, { openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false' });

  const stored = await repo.upstreams.getById(created.id);
  assertEquals((stored?.config as Record<string, unknown>).apiKey, 'sk-test');

  const list = await requestApp('/api/upstreams', { headers: { 'x-floway-session': adminSession } });
  const items = (await list.json()) as JsonObject[];
  assertEquals(items[0].config.apiKey, undefined);
});

test('PATCH /api/upstreams rejects kind changes and preserves the row', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });

  const create = await requestApp('/api/upstreams', authed(adminSession, createBody()));
  const created = (await create.json()) as Record<string, string>;
  assertEquals(typeof (await repo.upstreams.getById(created.id))?.version, 'number');

  const patch = await requestApp(`/api/upstreams/${created.id}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-floway-session': adminSession,
    },
    body: JSON.stringify({ kind: 'azure' }),
  });

  assertEquals(patch.status, 400);
  assertEquals((await repo.upstreams.getById(created.id))?.kind, 'custom');
});

test('PATCH /api/upstreams reports a concurrent save as a conflict', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const created = await (await requestApp('/api/upstreams', authed(adminSession, createBody()))).json() as { id: string };
  await flushBackground();
  const replace = vi.spyOn(repo.upstreams, 'replace').mockResolvedValueOnce(null);

  const response = await requestApp(`/api/upstreams/${created.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ name: 'Concurrent edit' }),
  });
  replace.mockRestore();

  assertEquals(response.status, 409);
  assertEquals((await repo.upstreams.getById(created.id))?.name, 'Test upstream');
});

test('PATCH /api/upstreams preserves omitted secrets and invalidates the old catalog', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });

  const create = await requestApp('/api/upstreams', authed(adminSession, createBody()));
  await flushBackground();
  const created = (await create.json()) as Record<string, string>;
  // A changed remote connection cannot serve the previous catalog.
  const storedBefore = await getRecord(repo, created.id);
  await seedModelsCache(repo.upstreams, created.id, {
    version: storedBefore.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: 1,
    models: [stubUpstreamModel({ id: 'stale-model', upstreamModelId: 'stale-model', endpoints: {} })],
  });

  await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    async () => {
      const patch = await requestApp(`/api/upstreams/${created.id}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-floway-session': adminSession,
        },
        body: JSON.stringify({
          config: {
            baseUrl: 'https://next.example.com',
            endpoints: { openaiResponses: {} },
          },
        }),
      });
      assertEquals(patch.status, 200);
      const response = (await patch.json()) as JsonObject;
      assertEquals(response.config.apiKey, 'sk-test');
      assertEquals(response.modelsCache, { fetchedAt: null, lastError: null, modelCount: null });
      await flushBackground();
    },
  );

  const updated = await repo.upstreams.getById(created.id);
  assertEquals((updated?.config as Record<string, unknown>).apiKey, 'sk-test');
  assertEquals(updated !== null && updated.version !== storedBefore.version, true);
  assertEquals((updated?.config as Record<string, unknown>).baseUrl, 'https://next.example.com');
  assertEquals((updated?.config as Record<string, unknown>).endpoints, { openaiResponses: {} });
  assertEquals(updated?.modelsCache.fetchedAt, null);
  assertEquals(await repo.upstreamModels.listByUpstream(created.id), []);
});

test('GET /api/upstreams/:id exposes cached editor rows without an upstream request', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const createdResponse = await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    async () => {
      const res = await requestApp('/api/upstreams', authed(adminSession, createBody({
        kind: 'copilot',
        name: 'Cached Remote',
        disabled_public_model_ids: ['hidden-model'],
      })));
      await flushBackground();
      return res;
    },
  );
  assertEquals(createdResponse.status, 201);
  const created = (await createdResponse.json()) as { id: string };
  const read = () => requestApp(`/api/upstreams/${created.id}`, { headers: { 'x-floway-session': adminSession } });

  const cold = await read();
  assertEquals(cold.status, 200);
  assertEquals(((await cold.json()) as JsonObject).cachedModels, null);

  const storedBefore = await getRecord(repo, created.id);
  await seedModelsCache(repo.upstreams, created.id, {
    version: storedBefore.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: 1_700_000_000_000,
    models: [
      stubUpstreamModel({ id: 'visible-model', upstreamModelId: 'visible-model', display_name: 'Visible' }),
      stubUpstreamModel({ id: 'hidden-model', upstreamModelId: 'hidden-model' }),
    ],
  });

  await withMockedFetch(
    request => { throw new Error(`Editor read unexpectedly fetched ${request.url}`); },
    async () => {
      const response = await read();
      assertEquals(response.status, 200);
      const body = (await response.json()) as JsonObject;
      assertEquals(body.modelsCache.modelCount, 1);
      assertEquals(body.cachedModels.map((model: { publicModelId: string }) => model.publicModelId), ['hidden-model', 'visible-model']);
      const visible = body.cachedModels.find((model: { publicModelId: string }) => model.publicModelId === 'visible-model');
      assertEquals(visible.display_name, 'Visible');
      assertEquals(visible.upstreamData, undefined);
    },
  );
});

test('GET /api/upstreams/:id preserves decisionTarget and rerankTarget on cachedModels', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const createdResponse = await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    async () => {
      const res = await requestApp('/api/upstreams', authed(adminSession, createBody({
        kind: 'copilot',
        name: 'Decision Cache',
      })));
      await flushBackground();
      return res;
    },
  );
  assertEquals(createdResponse.status, 201);
  const created = (await createdResponse.json()) as { id: string };
  const stored = await getRecord(repo, created.id);
  await seedModelsCache(repo.upstreams, created.id, {
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: 1_700_000_000_000,
    models: [
      stubUpstreamModel({
        id: 'microsoft-decision-1-1',
        upstreamModelId: 'microsoft-decision-1-1',
        kind: 'decision',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'typesafe-systemone' },
      }),
      stubUpstreamModel({
        id: 'rerank-auto',
        upstreamModelId: 'rerank-auto',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v2', path: '/v2/rerank' },
      }),
    ],
  });

  const response = await requestApp(`/api/upstreams/${created.id}`, { headers: { 'x-floway-session': adminSession } });
  assertEquals(response.status, 200);
  const body = (await response.json()) as JsonObject;
  const decision = body.cachedModels.find((model: { publicModelId: string }) => model.publicModelId === 'microsoft-decision-1-1');
  const rerank = body.cachedModels.find((model: { publicModelId: string }) => model.publicModelId === 'rerank-auto');
  assertEquals(decision.decisionTarget, { protocol: 'typesafe-systemone' });
  assertEquals(rerank.rerankTarget, { protocol: 'cohere-v2', path: '/v2/rerank' });
});

test('POST /api/upstreams/:id/list-models reads the saved config and publishes a fresh snapshot', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const savedRecord: UpstreamRecord = buildMockUpstreamRecord({
    id: 'up_refresh',
    name: 'Refresh Upstream',
    config: { ...mockConfig, apiKey: 'sk-refresh' },
  });
  await saveUpstreamForTest(repo.upstreams, savedRecord);

  let upstreamCalls = 0;
  await withMockedFetch(
    async request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        upstreamCalls += 1;
        return jsonResponse(mockModelsResponse([{ id: 'fresh-model' }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const resp = await requestApp(`/api/upstreams/${savedRecord.id}/list-models`, {
        method: 'POST',
        headers: { 'x-floway-session': adminSession },
      });
      assertEquals(resp.status, 200);
      const body = (await resp.json()) as { data: Array<{ upstreamModelId?: string }>; modelsCache: { fetchedAt: number | null; modelCount: number | null } };
      assertEquals(body.data.map(m => m.upstreamModelId), ['fresh-model']);
      assertEquals(body.modelsCache.modelCount, 1);
      assertEquals(typeof body.modelsCache.fetchedAt, 'number');
      assertEquals(upstreamCalls, 1);
      const cachedModels = await repo.upstreamModels.listByUpstream(savedRecord.id);
      assertEquals(cachedModels.map(entry => entry.model.id), ['fresh-model']);
      const stored = await requestApp(`/api/upstreams/${savedRecord.id}`, { headers: { 'x-floway-session': adminSession } });
      assertEquals(stored.status, 200);
      assertEquals(((await stored.json()) as JsonObject).cachedModels.map((model: { upstreamModelId: string }) => model.upstreamModelId), ['fresh-model']);
      assertEquals(upstreamCalls, 1);
    },
  );
});

test('saved model fetch rejects a config edit that wins before a failed response', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const record = buildMockUpstreamRecord();
  await saveUpstreamForTest(repo.upstreams, record);
  let release: ((response: Response) => void) | undefined;
  await withMockedFetch(
    () => new Promise<Response>(resolve => { release = resolve; }),
    async () => {
      const pending = requestApp(`/api/upstreams/${record.id}/list-models`, { method: 'POST', headers: { 'x-floway-session': adminSession } });
      await vi.waitFor(() => assertEquals(typeof release, 'function'));
      const current = await repo.upstreams.getById(record.id);
      if (current === null) throw new Error('upstream missing');
      await repo.upstreams.replace({
        previous: current,
        upstream: { ...current, config: { ...current.config as Record<string, unknown>, apiKey: 'changed' } },
      });
      release!(new Response('old failure', { status: 503 }));
      assertEquals((await pending).status, 409);
    },
  );
  assertEquals((await repo.upstreams.getById(record.id))?.modelsCache, { revision: null, fetchedAt: null, lastError: null });
});

test('model-listing failure belongs to the explicit Fetch after a successful Save', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const savedResponse = await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    async () => {
      const res = await requestApp('/api/upstreams', authed(adminSession, createBody()));
      await flushBackground();
      return res;
    },
  );
  assertEquals(savedResponse.status, 201);
  const saved = (await savedResponse.json()) as JsonObject;
  assertEquals(saved.modelsCache.lastError, null);
  const fetchResponse = await withMockedFetch(
    () => new Response('unavailable', { status: 503 }),
    () => requestApp(`/api/upstreams/${saved.id}/list-models`, { method: 'POST', headers: { 'x-floway-session': adminSession } }),
  );
  assertEquals(fetchResponse.status, 502);
  const failedFetch = await fetchResponse.json() as JsonObject;
  const failure = failedFetch.error;
  assertEquals(failure.code, 'upstream_model_listing_failed');
  assertEquals(failure.upstreamResponse, { status: 503, headers: [['content-type', 'text/plain;charset=UTF-8']], body: 'unavailable' });
  assertEquals(failedFetch.modelsCache.lastError.message, failure.message);
  assertEquals((await repo.upstreams.getById(saved.id))?.modelsCache.lastError?.message, failure.message);
});

test('POST /api/upstreams/:id/list-models returns 409 with modelsCache on UpstreamPluginDependencyUnavailableError and forwards request AbortSignal', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const record = buildMockUpstreamRecord({ id: 'up_dep_missing', name: 'Plugin Dep Custom' });
  await saveUpstreamForTest(repo.upstreams, record);

  const baseReg = upstreamRegistry.get('custom');
  let capturedSignal: AbortSignal | undefined;
  const getModelsSpy = vi.spyOn(baseReg, 'getModels').mockImplementation((_rec, options) => {
    capturedSignal = options.signal;
    return Promise.reject(
      new UpstreamPluginDependencyUnavailableError(
        'customModelMetadata',
        'acme.meta',
        'Custom model metadata provider "acme.meta" is not loaded.',
      ),
    );
  });

  try {
    const resp = await requestApp(`/api/upstreams/${record.id}/list-models`, {
      method: 'POST',
      headers: { 'x-floway-session': adminSession },
    });
    assertEquals(resp.status, 409);
    const body = (await resp.json()) as {
      error: string;
      modelsCache: { fetchedAt: number | null; lastError: { message: string; at: number } | null; modelCount: number | null };
    };
    assertEquals(body.error, 'Custom model metadata provider "acme.meta" is not loaded.');
    assertEquals(body.modelsCache.lastError?.message, body.error);
    assertEquals((await repo.upstreams.getById(record.id))?.modelsCache.lastError?.message, body.error);
    assertEquals(capturedSignal instanceof AbortSignal, true);
  } finally {
    getModelsSpy.mockRestore();
  }
});

test('PATCH /api/upstreams rejects config edits on an immutable-config upstream', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const immutable = buildMockUpstreamRecord({ id: 'up_immutable', kind: 'copilot' });
  await saveUpstreamForTest(repo.upstreams, immutable);

  const patch = await requestApp(`/api/upstreams/${immutable.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
    body: JSON.stringify({ config: { baseUrl: 'https://hijack.example.com', apiKey: 'sk-hijack' } }),
  });
  assertEquals(patch.status, 400);
  const body = (await patch.json()) as { error: string };
  assertEquals(body.error.toLowerCase().includes('copilot'), true);
});

test('GET /api/upstreams drops a fallback entry whose proxy is gone, keeping direct transports', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  await repo.proxies.insert({ id: 'p_live', name: 'Live', url: 'socks5://198.51.100.10:1080', dialTimeoutSeconds: null });

  const create = await requestApp('/api/upstreams', authed(adminSession, createBody({ proxy_fallback_list: [{ id: 'p_live' }, { id: 'direct_fetch' }] })));
  const created = (await create.json()) as { id: string };
  // A proxy delete is refused while an upstream still names it, so reach past
  // the route to reproduce a raced delete or a hand-edited row.
  const stored = await repo.upstreams.getById(created.id);
  await saveUpstreamForTest(repo.upstreams, { ...stored!, proxyFallbackList: [{ id: 'p_gone' }, { id: 'p_live' }, { id: 'direct_fetch' }] });

  const single = await requestApp(`/api/upstreams/${created.id}`, { headers: { 'x-floway-session': adminSession } });
  assertEquals(single.status, 200);
  assertEquals(((await single.json()) as JsonObject).proxy_fallback_list, [{ id: 'p_live' }, { id: 'direct_fetch' }]);

  const list = await requestApp('/api/upstreams', { headers: { 'x-floway-session': adminSession } });
  const rows = (await list.json()) as JsonObject[];
  assertEquals(rows.find(row => row.id === created.id)?.proxy_fallback_list, [{ id: 'p_live' }, { id: 'direct_fetch' }]);

  // The stored row keeps the entry: only a write that targets the list rewrites it.
  assertEquals((await repo.upstreams.getById(created.id))?.proxyFallbackList.map(entry => entry.id), ['p_gone', 'p_live', 'direct_fetch']);
});

test('DELETE /api/upstreams cascades to that upstream\'s proxy backoff rows', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  await repo.proxies.insert({ id: 'p_a', name: 'A', url: 'socks5://198.51.100.10:1080', dialTimeoutSeconds: null });

  const create = await requestApp('/api/upstreams', authed(adminSession, createBody({ proxy_fallback_list: [{ id: 'p_a' }] })));
  const created = (await create.json()) as { id: string };
  const sibling = await requestApp('/api/upstreams', authed(adminSession, createBody({ name: 'Sibling', proxy_fallback_list: [{ id: 'p_a' }] })));
  const kept = (await sibling.json()) as { id: string };

  await repo.proxyBackoffs.recordDialFailure('p_a', created.id, 'tcp refused', TEST_PROXY_DIAL_BACKOFF_POLICY);
  await repo.proxyBackoffs.recordDialFailure('p_a', kept.id, 'tcp refused', TEST_PROXY_DIAL_BACKOFF_POLICY);
  assertEquals((await repo.proxyBackoffs.listAll()).length, 2);

  const del = await requestApp(`/api/upstreams/${created.id}`, {
    method: 'DELETE',
    headers: { 'x-floway-session': adminSession },
  });
  assertEquals(del.status, 200);

  const remaining = await repo.proxyBackoffs.listAll();
  assertEquals(remaining.length, 1);
  assertEquals(remaining[0]!.upstreamId, kept.id);
});

test('non-fetching upstreams omit fetchedAt in dashboard modelsCache projections', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const manualModel = {
    upstreamModelId: 'qwen3-32b',
    publicModelId: 'qwen3-32b',
    kind: 'generation',
    endpoints: { openaiChatCompletions: {} },
  };

  const customResp = await requestApp('/api/upstreams', authed(adminSession, createBody({
    name: 'Manual Custom',
    config: {
      ...mockConfig,
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
    manual_models: [manualModel],
  })));
  assertEquals(customResp.status, 201);
  const custom = (await customResp.json()) as JsonObject;
  assertEquals(custom.modelsCache, { fetchedAt: null, lastError: null, modelCount: 1 });
  assertEquals(typeof (await getRecord(repo, custom.id)).modelsCache.fetchedAt, 'number');

  const customDetailResp = await requestApp(`/api/upstreams/${custom.id}`, authed(adminSession));
  assertEquals(customDetailResp.status, 200);
  const customDetail = (await customDetailResp.json()) as JsonObject;
  assertEquals(customDetail.modelsCache, { fetchedAt: null, lastError: null, modelCount: 1 });
  assertEquals(customDetail.cachedModels, []);

  const azureResp = await requestApp('/api/upstreams', authed(adminSession, createBody({
    kind: 'azure',
    name: 'Manual Azure',
    manual_models: [manualModel],
  })));
  assertEquals(azureResp.status, 201);
  const azure = (await azureResp.json()) as JsonObject;
  assertEquals(azure.modelsCache, { fetchedAt: null, lastError: null, modelCount: 1 });
  assertEquals(typeof (await getRecord(repo, azure.id)).modelsCache.fetchedAt, 'number');
});
