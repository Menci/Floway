import assert from 'node:assert/strict';

import type { ExecutionContext } from 'hono';

import { initCloudflareStaticPlatform } from '../../src/bootstrap.ts';
import { createSvalPluginServerLoader } from '../../src/plugin-sval-loader.ts';
import { createApp } from '@floway-dev/gateway';
import { initDumpBroker } from '@floway-dev/gateway-dump';
import { initPluginServerLoader } from '@floway-dev/gateway-plugins';
import type { PluginRuntimeReport, PluginWebRuntimeResponse } from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing/memory';
import {
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  type GatewayRuntimeBindings,
} from '@floway-dev/gateway-runtime';
import { runScheduledMaintenance } from '@floway-dev/gateway-scheduled';
import {
  initEnv,
  initExternalResourceFetcher,
  initFetch,
  initFileStore,
  initImageCacheStore,
  type FileStore,
} from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';
import { upstreamRegistry } from '@floway-dev/upstream';

interface MockUpstreamBinding {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

interface SubjectEnv {
  readonly UPSTREAM: MockUpstreamBinding;
}

interface RunnerEnv {
  readonly SUBJECT: MockUpstreamBinding;
  readonly ARCHIVES_JSON: string;
}

const ADMIN_KEY = 'workerd-plugins-admin-key';

const toSseBody = (events: ReadonlyArray<Record<string, unknown> | '[DONE]'>): string =>
  events.map(ev => `data: ${ev === '[DONE]' ? '[DONE]' : JSON.stringify(ev)}\n\n`).join('');

const chunkedSseResponse = (chunks: readonly string[]): Response => {
  const encoder = new TextEncoder();
  let idx = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[idx]!));
      idx += 1;
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
};

// --- Mock upstream service worker (runs in its own workerd IoContext) ---
export const upstreamWorker = {
  fetch(req: Request): Response {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/login/device/code')) {
      return Response.json({
        device_code: 'wd_dev_code',
        user_code: 'WRKD-2026',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (url.pathname.endsWith('/copilot_internal/v2/token')) {
      return Response.json({
        token: 'ghu_workerd_copilot_token',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        endpoints: { api: 'https://api.githubcopilot.com' },
      });
    }
    if (url.pathname.endsWith('/models')) {
      if (url.hostname === 'acme-meta.workerd.test') {
        return Response.json({
          object: 'list',
          data: [
            {
              id: 'acme/nova-pro',
              acme_context_length: 200_000,
              acme_modalities: ['text', 'image'],
              acme_output_modalities: ['text'],
            },
            {
              id: 'text-embedding-3-small',
            },
          ],
        });
      }
      return Response.json({
        object: 'list',
        data: [
          {
            id: 'gpt-4o',
            capabilities: {
              type: 'chat',
              supports: { streaming: true, tool_calls: true },
              limits: { max_context_window_tokens: 128000, max_output_tokens: 16384 },
            },
            supported_endpoints: ['/chat/completions'],
          },
        ],
      });
    }
    if (url.pathname.endsWith('/chat/completions')) {
      if (url.hostname === 'api.githubcopilot.com') {
        return chunkedSseResponse([
          toSseBody([
            {
              id: 'chatcmpl-copilot-wd',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'gpt-4o',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"msg":' } }],
                },
                finish_reason: null,
              }],
            },
          ]),
          toSseBody([
            {
              id: 'chatcmpl-copilot-wd',
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: 'gpt-4o',
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '\n  "from-workerd-copilot"}' } }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            },
            '[DONE]',
          ]),
        ]);
      }

      return chunkedSseResponse([
        toSseBody([
          {
            id: 'chatcmpl-wd-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'workerd-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hello ' }, finish_reason: null }],
          },
        ]),
        toSseBody([
          {
            id: 'chatcmpl-wd-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'workerd-model',
            choices: [{ index: 0, delta: { content: 'from workerd sval' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
          },
          '[DONE]',
        ]),
      ]);
    }
    return new Response(`Unexpected mock upstream request: ${req.method} ${req.url}`, { status: 404 });
  },
};

// --- Subject worker (runs Floway app + patched sval plugin loader inside real workerd) ---
initCloudflareStaticPlatform();
initPluginServerLoader(createSvalPluginServerLoader());
const pendingBackground = new Set<Promise<unknown>>();
initBackgroundSchedulerResolver(c => promise => {
  const tracked = promise.finally(() => {
    pendingBackground.delete(tracked);
  });
  pendingBackground.add(tracked);
  c.executionCtx.waitUntil(tracked);
});

let repo = new InMemoryRepo();
let fileStore: FileStore = new MemoryFileStore();
let pluginListCalls = 0;
let failPluginList = false;

const instrumentPluginsRepo = (targetRepo: InMemoryRepo): void => {
  const originalList = targetRepo.plugins.list.bind(targetRepo.plugins);
  targetRepo.plugins.list = async () => {
    pluginListCalls += 1;
    if (failPluginList) {
      throw new Error('plugins.list must not be called on this route');
    }
    return await originalList();
  };
};
instrumentPluginsRepo(repo);

initRepo(repo);
initFileStore(fileStore);
initImageCacheStore({ async get() { return null; }, async put() {}, async sweepExpired() {} });
initDumpBroker({
  publish: async () => {},
  async *subscribe() {},
  closeChannel: async () => {},
});
initEnv(name => (name === 'ADMIN_KEY' ? ADMIN_KEY : undefined));
initExternalResourceFetcher(() => Promise.reject(new Error('External fetches disabled in test')));

const unusedBinding = <T>(name: string): T =>
  new Proxy({}, {
    get: (_target, prop) => () => {
      throw new Error(`Unexpected ${name}.${String(prop)} call in workerd plugin test`);
    },
  }) as T;

const createBindings = (): GatewayRuntimeBindings => ({
  repo,
  fileStore,
  imageProcessor: unusedBinding<GatewayRuntimeBindings['imageProcessor']>('imageProcessor'),
  externalResourceFetcher: () => Promise.reject(new Error('External fetches disabled in test')),
  dumpStore: unusedBinding<GatewayRuntimeBindings['dumpStore']>('dumpStore'),
  dumpBroker: unusedBinding<GatewayRuntimeBindings['dumpBroker']>('dumpBroker'),
});
let bindings: GatewayRuntimeBindings = createBindings();
initGatewayRuntimeBindingsResolver(() => bindings);

const { app, pluginManager, createPluginScheduledJobExecutor } = createApp({
  pluginManagerOptions: {
    activationMode: 'lazy',
    maxActiveServerPlugins: 2,
    maxCachedWebAssetPlugins: 8,
  },
});
let activeUpstreamBinding: MockUpstreamBinding | null = null;
initFetch(async (input, init) => {
  if (activeUpstreamBinding === null) throw new Error('Missing mock UPSTREAM binding');
  return await activeUpstreamBinding.fetch(input, init as RequestInit | undefined);
});

const resetAllState = (): void => {
  pluginManager.resetForTesting();
  repo = new InMemoryRepo();
  pluginListCalls = 0;
  failPluginList = false;
  instrumentPluginsRepo(repo);
  fileStore = new MemoryFileStore();
  initRepo(repo);
  initFileStore(fileStore);
  bindings = createBindings();
};

export const subjectWorker = {
  async fetch(req: Request, env: SubjectEnv, ctx: ExecutionContext): Promise<Response> {
    activeUpstreamBinding = env.UPSTREAM;
    const url = new URL(req.url);

    // Internal test harness hooks for asserting isolate state without mutating
    // the persistent repo/fileStore (simulating Workers cold starts).
    if (url.pathname === '/__test/reset-all') {
      resetAllState();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/simulate-cold-start') {
      pluginManager.resetForTesting();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/flush-background') {
      while (pendingBackground.size > 0) {
        await Promise.allSettled([...pendingBackground]);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/plugin-queries') {
      if (url.searchParams.get('reset') === '1') {
        pluginListCalls = 0;
      }
      const failParam = url.searchParams.get('fail');
      if (failParam === '1') failPluginList = true;
      if (failParam === '0') failPluginList = false;
      return Response.json({ pluginListCalls, failPluginList });
    }
    if (url.pathname === '/__test/stale-fingerprint') {
      const id = url.searchParams.get('id');
      assert.ok(id);
      const stored = await repo.plugins.getById(id);
      assert.ok(stored);
      await repo.plugins.updateEvaluation(stored.id, stored.sha256, {
        archiveIncompatible: false,
        archiveDiagnosticsJson: null,
        serverStatus: stored.serverStatus ?? 'active',
        serverDiagnosticsJson: stored.serverDiagnosticsJson,
        serverCompatFingerprint: 'stale-host-compat-fingerprint',
      });
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/run-scheduled') {
      const location = url.searchParams.get('location') ?? 'SJC';
      const executePluginScheduledJob = createPluginScheduledJobExecutor({ repo, fileStore });
      await runScheduledMaintenance(location, promise => ctx.waitUntil(promise), {
        executePluginScheduledJob,
      });
      return Response.json({
        activePlugins: pluginManager.getActiveServerPluginIdsForTesting(),
        runs: (await repo.pluginStorage.kvGet('example.cron', 'runs', Date.now()))?.valueJson ?? null,
        lastLocation: (await repo.pluginStorage.kvGet('example.cron', 'lastLocation', Date.now()))?.valueJson ?? null,
        job: (await repo.pluginScheduledJobs.listAll()).find(
          row => row.pluginId === 'example.cron' && row.jobId === 'example.cron:heartbeat',
        ) ?? null,
      });
    }
    if (url.pathname === '/__test/state') {
      const kind = url.searchParams.get('kind');
      return Response.json({
        activePlugins: pluginManager.getActiveServerPluginIdsForTesting(),
        pluginListCalls,
        ...(kind ? { hasKind: upstreamRegistry.has(kind), owner: upstreamRegistry.getPluginOwner(kind) } : {}),
      });
    }

    if ((req as { cf?: unknown }).cf === undefined) {
      Object.defineProperty(req, 'cf', { value: { colo: 'SJC' }, configurable: true });
    }
    return await app.fetch(req, env, ctx);
  },
};

// --- Runner tests executed directly by `workerd test` ---
const decodeBase64 = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const loadArchiveMap = (env: RunnerEnv): Record<string, Uint8Array> => {
  const raw = JSON.parse(env.ARCHIVES_JSON) as Record<string, string>;
  const map: Record<string, Uint8Array> = {};
  for (const [name, b64] of Object.entries(raw)) {
    map[name] = decodeBase64(b64);
  }
  return map;
};

const adminHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'x-floway-admin-key': ADMIN_KEY,
  ...extra,
});

const uploadPlugin = async (env: RunnerEnv, bytes: Uint8Array): Promise<PluginRuntimeReport> => {
  const res = await env.SUBJECT.fetch('https://subject.internal/api/plugins', {
    method: 'POST',
    headers: adminHeaders({ 'content-type': 'application/octet-stream' }),
    body: toArrayBuffer(bytes),
  });
  const body = await res.json() as PluginRuntimeReport & { error?: string };
  assert.equal(res.status, 201, `upload failed: ${JSON.stringify(body)}`);
  return body;
};

const createApiKey = async (env: RunnerEnv, name: string): Promise<string> => {
  const res = await env.SUBJECT.fetch('https://subject.internal/api/keys', {
    method: 'POST',
    headers: adminHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ name }),
  });
  const body = await res.json() as { key?: string; error?: string };
  assert.equal(res.status, 201, `create key failed: ${JSON.stringify(body)}`);
  assert.ok(body.key);
  return body.key;
};

const THIRD_PARTY_ARCHIVE_KEYS = new Set(['acme', 'beta', 'gamma', 'delta', 'crasher', 'vendorEnricher', 'opsConsole', 'cron']);

const fetchSubject = async (
  env: RunnerEnv,
  path: string,
  init?: RequestInit,
): Promise<{ readonly status: number; readonly text: string }> => {
  const res = await env.SUBJECT.fetch(`https://subject.internal${path}`, init);
  const text = await res.text();
  return { status: res.status, text };
};

const fetchSubjectJson = async <T>(
  env: RunnerEnv,
  path: string,
  init?: RequestInit,
): Promise<{ readonly status: number; readonly data: T; readonly text: string }> => {
  const { status, text } = await fetchSubject(env, path, init);
  return { status, data: JSON.parse(text) as T, text };
};

export const allBuiltinsLoadAndRollbackInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);
    const builtinVendors = Object.keys(archives)
      .filter(name => !THIRD_PARTY_ARCHIVE_KEYS.has(name))
      .sort();
    assert.ok(builtinVendors.length > 0, 'expected prebuilt built-in archives');

    for (const vendor of builtinVendors) {
      const archive = archives[vendor];
      assert.ok(archive, `missing prebuilt archive for ${vendor}`);
      const report = await uploadPlugin(env, archive);
      assert.equal(report.status, 'active', `${vendor} status: ${JSON.stringify(report)}`);
      assert.equal(report.serverStatus, 'standby', `${vendor} serverStatus: ${JSON.stringify(report)}`);

      const blueprint = await fetchSubject(env, `/api/upstreams/blueprint?kind=${vendor}`, {
        headers: adminHeaders(),
      });
      assert.equal(blueprint.status, 200, `${vendor} blueprint failed: ${blueprint.text}`);

      const { data: state } = await fetchSubjectJson<{ owner: string | null }>(
        env,
        `/__test/state?kind=${vendor}`,
      );
      assert.equal(state.owner, report.id);

      const webEntry = report.manifest?.web?.entry;
      assert.ok(webEntry);
      const asset = await fetchSubject(
        env,
        `/api/plugins/${report.id}/${report.sha256}/assets/${webEntry}`,
        { headers: adminHeaders() },
      );
      assert.equal(asset.status, 200);
      assert.ok(asset.text.includes('__flowayImport'));

      const del = await fetchSubject(env, `/api/plugins/${report.id}`, {
        method: 'DELETE',
        headers: adminHeaders(),
      });
      assert.equal(del.status, 200);

      const { data: after } = await fetchSubjectJson<{ owner: string | null; hasKind: boolean }>(
        env,
        `/__test/state?kind=${vendor}`,
      );
      assert.equal(after.owner, null);
      assert.equal(after.hasKind, true);
    }
  },
};

export const customAndCopilotStreamingAndDynamicRouteInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    // 1. Custom built-in plugin: upload + streaming SSE through sval async generator.
    const customReport = await uploadPlugin(env, archives.custom!);
    assert.equal(customReport.status, 'active');

    const apiKey = await createApiKey(env, 'workerd-stream-key');
    const createCustom = await fetchSubject(env, '/api/upstreams', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        kind: 'custom',
        name: 'Workerd Custom',
        hue: 210,
        enabled: true,
        proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
        config: {
          baseUrl: 'https://custom.workerd.test',
          apiKey: 'sk-wd',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: false, authStyle: 'bearer' },
        },
        manual_models: [
          {
            upstreamModelId: 'workerd-model',
            endpoints: { openaiChatCompletions: {} },
          },
        ],
      }),
    });
    assert.equal(createCustom.status, 201, createCustom.text);

    const customChat = await fetchSubject(env, '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'workerd-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(customChat.status, 200);
    assert.ok(customChat.text.includes('hello '), `unexpected custom SSE: ${customChat.text}`);
    assert.ok(customChat.text.includes('from workerd sval'), `unexpected custom SSE: ${customChat.text}`);
    assert.ok(customChat.text.includes('[DONE]'));

    // 2. Copilot built-in plugin: dynamic OAuth route + tool-call streaming (checkWhitespaceOverflow in sval).
    const copilotReport = await uploadPlugin(env, archives.copilot!);
    assert.equal(copilotReport.status, 'active');

    const deviceStart = await fetchSubject(env, '/api/upstreams/copilot/oauth/device-login/start', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        record: {
          id: '',
          kind: 'copilot',
          name: 'Copilot Draft',
          enabled: true,
          proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
          config: { githubHost: 'github.com' },
          state: null,
        },
      }),
    });
    assert.equal(deviceStart.status, 200, deviceStart.text);
    const deviceStartBody = JSON.parse(deviceStart.text) as { user_code?: string };
    assert.equal(deviceStartBody.user_code, 'WRKD-2026');

    const createCopilot = await fetchSubject(env, '/api/upstreams', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        kind: 'copilot',
        name: 'Workerd Copilot',
        hue: 120,
        enabled: true,
        proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
        config: {
          githubHost: 'github.com',
          githubToken: 'gho_workerd_test',
          user: { id: 1, login: 'workerd-tester', avatar_url: '', name: null },
        },
        state: null,
      }),
    });
    assert.equal(createCopilot.status, 201, createCopilot.text);
    const createdCopilot = JSON.parse(createCopilot.text) as { id: string };
    await fetchSubject(env, '/__test/flush-background');

    const listModels = await fetchSubject(env, `/api/upstreams/${createdCopilot.id}/list-models`, {
      method: 'POST',
      headers: adminHeaders(),
    });
    assert.equal(listModels.status, 200, listModels.text);

    const copilotChat = await fetchSubject(env, '/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        messages: [{ role: 'user', content: 'run tool' }],
      }),
    });
    assert.equal(copilotChat.status, 200);
    assert.ok(copilotChat.text.includes('from-workerd-copilot'), `unexpected copilot SSE: ${copilotChat.text}`);
    assert.ok(copilotChat.text.includes('[DONE]'));
  },
};

export const lazyPostAuthFourPluginsNoStarvationInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    // 1. `/api/health` and unauthenticated routes must do ZERO D1 plugin queries and load ZERO plugins.
    await fetchSubject(env, '/__test/plugin-queries?reset=1&fail=1');

    const health = await fetchSubject(env, '/api/health');
    assert.equal(health.status, 200);
    const unauthUpstreams = await fetchSubject(env, '/api/upstreams');
    assert.equal(unauthUpstreams.status, 401);
    const unauthChat = await fetchSubject(env, '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'acme-chat', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauthChat.status, 401);

    const { data: queryStats } = await fetchSubjectJson<{ pluginListCalls: number }>(
      env,
      '/__test/plugin-queries',
    );
    assert.equal(queryStats.pluginListCalls, 0);
    let { data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state');
    assert.deepEqual(state.activePlugins, []);

    await fetchSubject(env, '/__test/plugin-queries?fail=0');

    // 2. Install & configure 4 third-party plugins while `maxActiveServerPlugins: 2`.
    const fourPlugins = [
      { key: 'acme', kind: 'example.acme:acme' },
      { key: 'beta', kind: 'example.beta:beta' },
      { key: 'gamma', kind: 'example.gamma:gamma' },
      { key: 'delta', kind: 'example.delta:delta' },
    ] as const;
    for (const plugin of fourPlugins) {
      const report = await uploadPlugin(env, archives[plugin.key]!);
      assert.equal(report.status, 'active');
      assert.equal(report.serverStatus, 'standby');
    }

    // Installing in lazy mode must not activate plugins into the isolate.
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.deepEqual(state.activePlugins, []);

    const apiKey = await createApiKey(env, 'workerd-four-plugins-key');

    for (let i = 0; i < fourPlugins.length; i += 1) {
      const plugin = fourPlugins[i]!;
      const created = await fetchSubject(env, '/api/upstreams', {
        method: 'POST',
        headers: adminHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          kind: plugin.kind,
          name: `Workerd ${plugin.key}`,
          hue: 45 + i * 60,
          enabled: true,
          proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
          config: { baseUrl: `https://${plugin.key}.workerd.test/v1`, apiKey: `sk-${plugin.kind}` },
          manual_models: [
            {
              upstreamModelId: `${plugin.key}-chat`,
              endpoints: { openaiChatCompletions: {} },
            },
          ],
        }),
      });
      assert.equal(created.status, 201, `${plugin.kind} create failed: ${created.text}`);
      ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
      assert.ok(state.activePlugins.length <= 2, `active plugins exceeded cap: ${JSON.stringify(state.activePlugins)}`);
    }

    // 3. Cold isolate: `GET /api/upstreams` serializes all 4 cleanly without marking any unavailable.
    await fetchSubject(env, '/__test/simulate-cold-start');
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.deepEqual(state.activePlugins, []);

    const listedRes = await fetchSubjectJson<Array<{ kind: string; pluginUnavailable?: boolean; config: { apiKeySet?: boolean } }>>(
      env,
      '/api/upstreams',
      { headers: adminHeaders() },
    );
    assert.equal(listedRes.status, 200);
    assert.equal(listedRes.data.length, 4);
    for (const item of listedRes.data) {
      assert.equal(item.pluginUnavailable, undefined, `${item.kind} unexpectedly marked pluginUnavailable`);
      assert.equal(item.config.apiKeySet, true, `${item.kind} did not use plugin redaction serializer`);
    }
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.ok(state.activePlugins.length <= 2);

    // 4. Data-plane streaming across ALL 4 plugins (plus cycling back to `acme`) with zero starvation.
    const assertStreamWorks = async (key: string): Promise<void> => {
      const chat = await fetchSubject(env, '/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: `${key}-chat`,
          stream: true,
          messages: [{ role: 'user', content: `hello ${key}` }],
        }),
      });
      assert.equal(chat.status, 200, `${key} chat failed: ${chat.status} ${chat.text}`);
      assert.ok(chat.text.includes('from workerd sval'), `${key} unexpected SSE: ${chat.text}`);
      assert.ok(chat.text.includes('[DONE]'), `${key} missing [DONE]`);
      const { data: s } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state');
      assert.ok(s.activePlugins.length <= 2, `${key} exceeded cap: ${JSON.stringify(s.activePlugins)}`);
    };

    for (const plugin of [...fourPlugins, fourPlugins[0]!]) {
      await assertStreamWorks(plugin.key);
    }

    // 5. `GET /api/export` + `POST /api/import` round-trip spanning all 4 plugins with zero self-eviction.
    await fetchSubject(env, '/__test/simulate-cold-start');
    const exportRes = await fetchSubjectJson<{
      version: number;
      data: {
        upstreams: Array<{ kind: string; pluginUnavailable?: boolean; config: { apiKey?: string }; manual_models?: unknown[] }>;
      };
    }>(env, '/api/export', { headers: adminHeaders() });
    assert.equal(exportRes.status, 200);
    const exported = exportRes.data;
    assert.equal(exported.data.upstreams.length, 4);
    for (const item of exported.data.upstreams) {
      assert.equal(item.pluginUnavailable, undefined);
      assert.equal(item.config.apiKey, `sk-${item.kind}`);
      assert.equal(item.manual_models?.length, 1);
    }

    await fetchSubject(env, '/__test/simulate-cold-start');
    const importRes = await fetchSubject(env, '/api/import', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ version: exported.version, mode: 'replace', data: exported.data }),
    });
    assert.equal(importRes.status, 200, `import failed: ${importRes.text}`);
    const imported = JSON.parse(importRes.text) as { ok: boolean; imported: { upstreams: number } };
    assert.equal(imported.ok, true);
    assert.equal(imported.imported.upstreams, 4);

    // Every imported plugin upstream's manual model must be materialized and streamable immediately.
    for (const plugin of fourPlugins) {
      await assertStreamWorks(plugin.key);
    }
  },
};

export const coldIsolatePluginReportsNeverFabricateActiveInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    const healthyInstall = await uploadPlugin(env, archives.acme!);
    assert.equal(healthyInstall.status, 'active');
    assert.equal(healthyInstall.serverStatus, 'standby');

    const crashInstall = await uploadPlugin(env, archives.crasher!);
    assert.equal(crashInstall.serverStatus, 'failed', `expected failed crasher: ${JSON.stringify(crashInstall)}`);
    assert.ok(
      crashInstall.diagnostics.some(d => d.code === 'SETUP_THROW' && d.message.includes('boom from workerd sval setup')),
      `missing SETUP_THROW diagnostic: ${JSON.stringify(crashInstall.diagnostics)}`,
    );

    // Cold isolate must report real persisted 'failed' + diagnostics and 'active' (never fabricating 'active').
    await fetchSubject(env, '/__test/simulate-cold-start');
    const coldList = await fetchSubjectJson<{ plugins: PluginRuntimeReport[] }>(env, '/api/plugins', {
      headers: adminHeaders(),
    });
    assert.equal(coldList.status, 200);
    const byId = new Map(coldList.data.plugins.map(p => [p.id, p]));
    assert.equal(byId.get(healthyInstall.id)?.serverStatus, 'active');
    assert.equal(byId.get(crashInstall.id)?.serverStatus, 'failed');
    assert.ok(
      byId.get(crashInstall.id)?.diagnostics.some(d => d.code === 'SETUP_THROW' && d.message.includes('boom from workerd sval setup')),
    );

    const coldWebRuntime = await fetchSubjectJson<PluginWebRuntimeResponse>(env, '/api/plugins/web-runtime', {
      headers: adminHeaders(),
    });
    assert.equal(coldWebRuntime.status, 200);
    const webById = new Map(coldWebRuntime.data.plugins.map(p => [p.id, p]));
    assert.equal(webById.get(healthyInstall.id)?.serverStatus, 'active');
    assert.equal(webById.get(crashInstall.id)?.serverStatus, 'failed');

    // Host compat fingerprint change must surface 'standby' on cold isolate while keeping matching 'failed'.
    await fetchSubject(env, `/__test/stale-fingerprint?id=${encodeURIComponent(healthyInstall.id)}`);
    await fetchSubject(env, '/__test/simulate-cold-start');
    const afterUpgrade = await fetchSubjectJson<{ plugins: PluginRuntimeReport[] }>(env, '/api/plugins', {
      headers: adminHeaders(),
    });
    assert.equal(afterUpgrade.status, 200);
    const upgradedById = new Map(afterUpgrade.data.plugins.map(p => [p.id, p]));
    assert.equal(upgradedById.get(healthyInstall.id)?.serverStatus, 'standby');
    assert.equal(upgradedById.get(crashInstall.id)?.serverStatus, 'failed');
  },
};

export const customModelMetadataLazyAndKvPersistenceInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    const enricherReport = await uploadPlugin(env, archives.vendorEnricher!);
    assert.equal(enricherReport.status, 'active');
    assert.equal(enricherReport.serverStatus, 'standby');
    assert.equal(enricherReport.webStatus, 'not-provided');

    const providersRes = await fetchSubjectJson<{
      providers: Array<{ id: string; name: unknown }>;
    }>(env, '/api/upstreams/custom/metadata-providers', { headers: adminHeaders() });
    assert.equal(providersRes.status, 200);
    assert.deepEqual(providersRes.data.providers, [{
      id: 'acme.vendor-enricher',
      name: { en: 'Acme Vendor Enricher', 'zh-Hans': 'Acme 供应商元数据' },
    }]);
    let { data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state');
    assert.deepEqual(state.activePlugins, []);

    const createRes = await fetchSubjectJson<{ id: string }>(env, '/api/upstreams', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        kind: 'custom',
        name: 'Workerd Metadata Custom',
        hue: 210,
        enabled: false,
        proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
        config: {
          baseUrl: 'https://acme-meta.workerd.test',
          apiKey: 'sk-wd-meta',
          endpoints: { openaiChatCompletions: {} },
          ingressHeadersRules: [],
          modelsFetch: { enabled: true, authStyle: 'bearer' },
          metadataProviders: ['acme.vendor-enricher'],
        },
      }),
    });
    assert.equal(createRes.status, 201, createRes.text);
    const upstreamId = createRes.data.id;

    const firstList = await fetchSubjectJson<{
      data: Array<Record<string, unknown>>;
      modelsCache: { modelCount: number };
    }>(env, `/api/upstreams/${upstreamId}/list-models`, {
      method: 'POST',
      headers: adminHeaders(),
    });
    assert.equal(firstList.status, 200, firstList.text);
    assert.equal(firstList.data.modelsCache.modelCount, 2);
    const firstById = new Map(firstList.data.data.map(m => [m.upstreamModelId as string, m]));
    assert.deepEqual(firstById.get('acme/nova-pro')?.display_name, 'Acme Nova Pro (miss)');
    assert.deepEqual(firstById.get('acme/nova-pro')?.limits, { max_context_window_tokens: 200_000 });
    assert.deepEqual(firstById.get('acme/nova-pro')?.generation, {
      modalities: { input: ['text', 'image'], output: ['text'] },
    });
    assert.deepEqual(firstById.get('acme/nova-pro')?.pricing, {
      entries: [{ rates: { input_tokens: '0.0000025', output_tokens: '0.00001' } }],
    });
    assert.equal(firstById.get('text-embedding-3-small')?.kind, 'embedding');

    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.deepEqual(state.activePlugins, ['acme.vendor-enricher']);

    // Installing floway.builtin.custom exercises the host-shared contribution registry from a bundled upstream override across a cold isolate reload.
    const customOverride = await uploadPlugin(env, archives.custom!);
    assert.equal(customOverride.status, 'active');

    await fetchSubject(env, '/__test/simulate-cold-start');
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.deepEqual(state.activePlugins, []);

    const secondList = await fetchSubjectJson<{
      data: Array<Record<string, unknown>>;
    }>(env, `/api/upstreams/${upstreamId}/list-models`, {
      method: 'POST',
      headers: adminHeaders(),
    });
    assert.equal(secondList.status, 200, secondList.text);
    const secondById = new Map(secondList.data.data.map(m => [m.upstreamModelId as string, m]));
    assert.deepEqual(secondById.get('acme/nova-pro')?.display_name, 'Acme Nova Pro (hit)');
    assert.deepEqual(secondById.get('acme/nova-pro')?.limits, { max_context_window_tokens: 200_000 });
  },
};

export const controlRoutesSanitizedAndKvPersistsAcrossLruEvictionInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    const opsReport = await uploadPlugin(env, archives.opsConsole!);
    assert.equal(opsReport.status, 'active');
    assert.equal(opsReport.serverStatus, 'standby');
    await uploadPlugin(env, archives.acme!);
    await uploadPlugin(env, archives.beta!);

    let { data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state');
    assert.deepEqual(state.activePlugins, []);

    const created = await fetchSubjectJson<{ version: number }>(env, '/api/plugins/acme.ops-console/ext/note', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'persisted-across-lru' }),
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data.version, 1);

    assert.equal((await fetchSubject(env, '/api/upstreams/blueprint?kind=example.acme:acme', { headers: adminHeaders() })).status, 200);
    assert.equal((await fetchSubject(env, '/api/upstreams/blueprint?kind=example.beta:beta', { headers: adminHeaders() })).status, 200);
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.equal(state.activePlugins.includes('acme.ops-console'), false, `expected LRU eviction: ${JSON.stringify(state.activePlugins)}`);

    const readAfterEviction = await fetchSubjectJson<{
      envIsUndefined: boolean;
      operator: string;
      adminKeyStripped: boolean;
      traceId: string | null;
      text: string;
      version: number;
    }>(
      env,
      '/api/plugins/acme.ops-console/ext/note',
      { headers: adminHeaders({ 'x-trace-id': 'workerd-trace' }) },
    );
    assert.equal(readAfterEviction.status, 200, readAfterEviction.text);
    assert.deepEqual(readAfterEviction.data, {
      envIsUndefined: true,
      operator: 'admin',
      adminKeyStripped: true,
      traceId: 'workerd-trace',
      text: 'persisted-across-lru',
      version: 1,
    });
    ({ data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state'));
    assert.equal(state.activePlugins.includes('acme.ops-console'), true);
    assert.ok(state.activePlugins.length <= 2);
  },
};

export const scheduledJobRunsViaLazyLeaseAndPersistsKvInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await fetchSubject(env, '/__test/reset-all');
    const archives = loadArchiveMap(env);

    const installed = await uploadPlugin(env, archives.cron!);
    assert.equal(installed.status, 'active');
    assert.equal(installed.serverStatus, 'standby');

    const { data: state } = await fetchSubjectJson<{ activePlugins: string[] }>(env, '/__test/state');
    assert.deepEqual(state.activePlugins, []);

    const tick1 = await fetchSubjectJson<{
      activePlugins: string[];
      runs: string | null;
      lastLocation: string | null;
      job: { lastRunAt: number | null; lockedUntil: number | null; lastError: string | null } | null;
    }>(env, '/__test/run-scheduled?location=SJC');
    assert.equal(tick1.status, 200);
    assert.deepEqual(tick1.data.activePlugins, ['example.cron']);
    assert.equal(tick1.data.runs, '1');
    assert.equal(tick1.data.lastLocation, '"SJC"');
    assert.ok(tick1.data.job !== null && tick1.data.job.lastRunAt !== null);
    assert.equal(tick1.data.job.lockedUntil, null);
    assert.equal(tick1.data.job.lastError, null);
  },
};
