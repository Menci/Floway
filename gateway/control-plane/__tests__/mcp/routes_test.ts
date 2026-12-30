import { expect, test, vi } from 'vitest';

import { buildMockUpstreamRecord, requestApp, setupAppTest } from '../test-utils/app.ts';
import type { DumpRecord } from '@floway-dev/gateway-contracts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { fakeMeta, fakeRecord, installDumpStubs } from '@floway-dev/gateway-dump/testing';
import type { ApiKey } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest, tokenUsageMetrics } from '@floway-dev/gateway-repo/testing';

const post = async (key: string, body: unknown, headers: Record<string, string> = {}) =>
  await requestApp('/api/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const rpc = async (key: string, method: string, params?: unknown) =>
  await (await post(key, { jsonrpc: '2.0', id: 1, method, params })).json() as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };

const callTool = async (key: string, name: string, args: Record<string, unknown> = {}) => {
  const { result, error } = await rpc(key, 'tools/call', { name, arguments: args });
  if (result === undefined) throw new Error(error?.message);
  const { content, isError } = result as { content: [{ type: 'text'; text: string }]; isError: boolean };
  return { isError, body: JSON.parse(content[0].text) as Record<string, unknown> };
};

const adminKey: ApiKey = {
  id: 'key_admin',
  userId: 1,
  name: 'Admin key',
  key: 'raw_admin_key',
  serverSecret: '01'.repeat(32),
  createdAt: '2026-04-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
};

const recordStream = (record: DumpRecord) => new Response(JSON.stringify(record)).body!;

test('/api/mcp negotiates a protocol version and lists read-only tools', async () => {
  const { apiKey } = await setupAppTest();
  const initialize = async (protocolVersion: string) =>
    (await rpc(apiKey.key, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result;

  expect(await initialize('2025-06-18')).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
  expect(await initialize('1999-01-01')).toMatchObject({ protocolVersion: '2025-11-25' });
  expect((await rpc(apiKey.key, 'ping')).result).toEqual({});

  const { tools } = (await rpc(apiKey.key, 'tools/list')).result as { tools: Array<Record<string, unknown>> };
  expect(tools.map(tool => tool.name)).toEqual(['list_upstreams', 'list_requests', 'get_request', 'summarize_usage']);
  for (const tool of tools) {
    expect(tool).toMatchObject({ inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } });
  }
});

test('/api/mcp follows Streamable HTTP for notifications, other methods, versions, and malformed messages', async () => {
  const { apiKey } = await setupAppTest();

  const notification = await post(apiKey.key, { jsonrpc: '2.0', method: 'notifications/initialized' });
  expect([notification.status, await notification.text()]).toEqual([202, '']);

  for (const method of ['GET', 'DELETE']) {
    const response = await requestApp('/api/mcp', { method, headers: { authorization: `Bearer ${apiKey.key}` } });
    expect([response.status, response.headers.get('allow')]).toEqual([405, 'POST']);
  }

  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  expect((await post(apiKey.key, ping, { 'mcp-protocol-version': '2025-11-25' })).status).toBe(200);
  expect((await post(apiKey.key, ping, { 'mcp-protocol-version': '1999-01-01' })).status).toBe(400);
  expect(await (await post(apiKey.key, '{')).json()).toMatchObject({ id: null, error: { code: -32700 } });
  expect(await (await post(apiKey.key, [ping])).json()).toMatchObject({ id: null, error: { code: -32600 } });
  expect(await rpc(apiKey.key, 'resources/list')).toMatchObject({ error: { code: -32601 } });
  expect(await rpc(apiKey.key, 'tools/call', { name: 'nope' })).toMatchObject({ error: { code: -32602 } });
});

test('/api/mcp requires credentials and refuses a browser page on another origin', async () => {
  const { apiKey } = await setupAppTest();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };

  expect((await requestApp('/api/mcp', { method: 'POST', body: JSON.stringify(ping) })).status).toBe(401);
  expect((await post(apiKey.key, ping, { origin: 'https://attacker.example' })).status).toBe(403);
  expect((await post(apiKey.key, ping, { origin: 'null' })).status).toBe(403);
});

test('a tool reports invalid arguments as a tool error the model can correct', async () => {
  const { apiKey } = await setupAppTest();

  const { isError, body } = await callTool(apiKey.key, 'list_requests', { limit: 500, failed: true });
  expect(isError).toBe(true);
  expect(body.error).toMatch(/limit/);
  expect(body.error).toMatch(/failed/);
});

test('list_upstreams follows the caller\'s view access and leaves out configuration', async () => {
  const { repo, apiKey, upstream } = await setupAppTest();
  await repo.apiKeys.save(adminKey);
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: 'up_second', name: 'Second', sortOrder: 5 }));

  expect((await callTool(apiKey.key, 'list_upstreams')).body).toEqual({ upstreams: [] });

  const { upstreams } = (await callTool(adminKey.key, 'list_upstreams')).body as { upstreams: Array<Record<string, unknown>> };
  expect(upstreams.map(({ id }) => id).sort()).toEqual([upstream.id, 'up_second'].sort());
  for (const entry of upstreams) {
    expect(entry).toMatchObject({ enabled: true, modelsCache: expect.anything() });
    expect(entry).not.toHaveProperty('config');
  }
});

test('list_requests merges the caller\'s logged keys, newest first, and hides everyone else\'s', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save(adminKey);
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const second = { ...apiKey, id: 'key_second', name: 'Second key', key: 'raw_second', serverSecret: '02'.repeat(32), dumpRetentionSeconds: 3600 };
  await repo.apiKeys.save(second);
  await repo.apiKeys.save({ ...second, id: 'key_unlogged', key: 'raw_unlogged', serverSecret: '03'.repeat(32), dumpRetentionSeconds: null });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const list = vi.fn(stubs.store.list);
  initDumpStore({ ...stubs.store, list });
  stubs.seed(apiKey.id, fakeRecord({ id: 'r1', completedAt: 1000, status: 429, error: { kind: 'upstream' } }));
  stubs.seed(second.id, fakeRecord({ id: 'r2', completedAt: 2000, error: { kind: 'failed', reason: 'socket reset' } }));
  stubs.seed(apiKey.id, fakeRecord({ id: 'r3', completedAt: 3000, clientDisconnected: true }));
  stubs.seed(adminKey.id, fakeRecord({ id: 'r4', completedAt: 4000 }));

  const { requests } = (await callTool(apiKey.key, 'list_requests', { limit: 3, search: 'gpt' })).body as { requests: Array<Record<string, unknown>> };
  expect(requests.map(({ id, keyName, error }) => [id, keyName, error])).toEqual([
    ['r3', 'Primary key', 'client disconnected'],
    ['r2', 'Second key', 'socket reset'],
    ['r1', 'Primary key', 'upstream error'],
  ]);
  expect(list.mock.calls.map(([keyId]) => keyId).sort()).toEqual([apiKey.id, second.id].sort());
  expect(list.mock.calls[0]![1]).toEqual({ limit: 3, failures: true, q: 'gpt' });

  expect((await callTool(apiKey.key, 'list_requests', { keyId: adminKey.id })).body).toEqual({ requests: [] });
});

test('get_request shows every upstream attempt with credentials redacted and bodies bounded', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const record: DumpRecord = {
    meta: fakeMeta({ id: 'r1', status: 200 }),
    request: { method: 'POST', path: '/v1/x', headers: [['authorization', 'Bearer client-secret']], body: { encoding: 'utf8', data: 'private prompt' } },
    capture: {
      exchanges: [{
        upstreamId: 'up_a',
        request: {
          url: 'https://upstream.example/v1?key=url-secret&alt=sse',
          method: 'POST',
          headers: [['x-goog-api-key', 'header-secret'], ['content-type', 'application/json']],
          body: { encoding: 'utf8', data: 'private prompt' },
        },
        response: {
          status: 429,
          headers: [['set-cookie', 'cookie-secret'], ['x-ratelimit-remaining-tokens', '0']],
          body: { encoding: 'base64', data: btoa('{"error":"slow down"}') },
          complete: true,
          error: null,
        },
        error: null,
      }, {
        upstreamId: 'up_b',
        request: { url: 'https://other.example/v1', method: 'POST', headers: [], body: { encoding: 'utf8', data: '' } },
        response: null,
        error: 'connect ECONNREFUSED',
      }],
    },
    response: { status: 200, headers: [], body: { type: 'bytes', body: { encoding: 'utf8', data: 'x'.repeat(50_000) } } },
  };
  initDumpStore({ ...stubs.store, openWireStream: async (keyId, id) => keyId === apiKey.id && id === 'r1' ? recordStream(record) : null });

  const { isError, body } = await callTool(apiKey.key, 'get_request', { keyId: apiKey.id, id: 'r1' });
  expect(isError).toBe(false);
  expect(body.attempts).toMatchObject([{
    upstreamId: 'up_a',
    url: 'https://upstream.example/v1?key=%5Bredacted%5D&alt=sse',
    requestHeaders: [['x-goog-api-key', '[redacted]'], ['content-type', 'application/json']],
    status: 429,
    responseHeaders: [['set-cookie', '[redacted]'], ['x-ratelimit-remaining-tokens', '0']],
    response: { text: '{"error":"slow down"}' },
  }, {
    upstreamId: 'up_b',
    status: null,
    error: 'connect ECONNREFUSED',
  }]);
  expect(body.clientResponse).toMatchObject({ status: 200, body: { omittedChars: expect.any(Number) } });
  const text = JSON.stringify(body);
  expect(text.length).toBeLessThan(20_000);
  expect(text).not.toMatch(/-secret|private prompt/);

  await repo.apiKeys.save(adminKey);
  expect(await callTool(adminKey.key, 'get_request', { keyId: apiKey.id, id: 'r1' }))
    .toEqual({ isError: true, body: { error: 'Record not found' } });
});

test('get_request stops reading a record that is too large to parse in memory', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const cancel = vi.fn();
  initDumpStore({
    ...stubs.store,
    openWireStream: async () => new ReadableStream({
      pull: controller => { controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel,
    }),
  });

  const { isError, body } = await callTool(apiKey.key, 'get_request', { keyId: apiKey.id, id: 'r1' });
  expect(isError).toBe(true);
  expect(body.error).toMatch(/too large/);
  expect(cancel).toHaveBeenCalledOnce();
});

test('summarize_usage covers the current hour and follows the caller\'s visibility', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save(adminKey);
  const hour = new Date().toISOString().slice(0, 13);
  const seed = async (keyId: string, model: string, usageHour: string, requests: number) => await repo.usage.set({
    keyId, model, upstream: 'up_a', hour: usageHour, pricingSelector: {}, requests,
    metrics: tokenUsageMetrics({ input: requests * 10, output: requests }, { input_tokens: '0.1', output_tokens: '0.2' }),
  });
  await seed(apiKey.id, 'small', hour, 1);
  await seed(adminKey.id, 'large', hour, 4);
  await seed(adminKey.id, 'large', '2020-01-01T00', 100);

  const admin = (await callTool(adminKey.key, 'summarize_usage')).body;
  expect(admin).toMatchObject({ total: { requests: 5 }, models: [{ model: 'large', requests: 4 }, { model: 'small', requests: 1 }], upstreams: [{ upstreamId: 'up_a', requests: 5 }] });
  const user = (await callTool(apiKey.key, 'summarize_usage', { hours: 1 })).body;
  expect(user).toMatchObject({ total: { requests: 1 }, models: [{ model: 'small' }] });
  expect((user.models as unknown[])).toHaveLength(1);
});
