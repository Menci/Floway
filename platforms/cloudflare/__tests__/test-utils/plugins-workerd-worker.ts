import assert from 'node:assert/strict';

import type { ExecutionContext } from 'hono';

import { initCloudflareStaticPlatform } from '../../src/bootstrap.ts';
import { syncCloudflarePluginsForRequest } from '../../src/plugin-sync.ts';
import { createApp } from '@floway-dev/gateway';
import { getPluginManager, initPluginServerLoader } from '@floway-dev/gateway-plugins';
import { createSvalPluginServerLoader } from '@floway-dev/gateway-plugins/sval';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { initRepo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing/memory';
import {
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  type GatewayRuntimeBindings,
} from '@floway-dev/gateway-runtime';
import {
  initEnv,
  initExternalResourceFetcher,
  initFetch,
  initFileStore,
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
const svalLoader = createSvalPluginServerLoader({ maxActivePlugins: 2, maxCachedModules: 2 });
initPluginServerLoader(svalLoader);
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
initRepo(repo);
initFileStore(fileStore);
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

const app = createApp();
let activeUpstreamBinding: MockUpstreamBinding | null = null;
initFetch(async (input, init) => {
  if (activeUpstreamBinding === null) throw new Error('Missing mock UPSTREAM binding');
  return await activeUpstreamBinding.fetch(input, init as RequestInit | undefined);
});

const resetAllState = (): void => {
  getPluginManager().resetForTesting();
  svalLoader.clearCacheForTesting();
  repo = new InMemoryRepo();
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
      getPluginManager().resetForTesting();
      svalLoader.clearCacheForTesting();
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/flush-background') {
      while (pendingBackground.size > 0) {
        await Promise.allSettled([...pendingBackground]);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/state') {
      const kind = url.searchParams.get('kind');
      return Response.json({
        activePlugins: getPluginManager().getActiveServerPluginIdsForTesting(),
        cachedModules: svalLoader.cachedModuleCount,
        ...(kind ? { hasKind: upstreamRegistry.has(kind), owner: upstreamRegistry.getPluginOwner(kind) } : {}),
      });
    }

    if ((req as { cf?: unknown }).cf === undefined) {
      Object.defineProperty(req, 'cf', { value: { colo: 'SJC' }, configurable: true });
    }
    await syncCloudflarePluginsForRequest(req, repo, fileStore);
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

export const allBuiltinsLoadAndRollbackInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await env.SUBJECT.fetch('https://subject.internal/__test/reset-all');
    const archives = loadArchiveMap(env);
    const builtinVendors = [
      'azure',
      'chatgpt',
      'claude-code',
      'copilot',
      'custom',
      'kimi-code',
      'ollama',
      'vertex',
    ];

    for (const vendor of builtinVendors) {
      const archive = archives[vendor];
      assert.ok(archive, `missing prebuilt archive for ${vendor}`);
      const report = await uploadPlugin(env, archive);
      assert.equal(report.status, 'active', `${vendor} status: ${JSON.stringify(report)}`);
      assert.equal(report.serverStatus, 'active', `${vendor} serverStatus: ${JSON.stringify(report)}`);
      assert.deepEqual(report.overridesBuiltins, [vendor]);

      const stateRes = await env.SUBJECT.fetch(`https://subject.internal/__test/state?kind=${vendor}`);
      const state = await stateRes.json() as { owner: string | null };
      assert.equal(state.owner, report.id);

      const webEntry = report.manifest?.web?.entry;
      assert.ok(webEntry);
      const assetRes = await env.SUBJECT.fetch(
        `https://subject.internal/api/plugins/${report.id}/${report.sha256}/assets/${webEntry}`,
        { headers: adminHeaders() },
      );
      assert.equal(assetRes.status, 200);
      assert.ok((await assetRes.text()).includes('__flowayImport'));

      const delRes = await env.SUBJECT.fetch(`https://subject.internal/api/plugins/${report.id}`, {
        method: 'DELETE',
        headers: adminHeaders(),
      });
      assert.equal(delRes.status, 200);

      const afterRes = await env.SUBJECT.fetch(`https://subject.internal/__test/state?kind=${vendor}`);
      const after = await afterRes.json() as { owner: string | null; hasKind: boolean };
      assert.equal(after.owner, null);
      assert.equal(after.hasKind, true);
    }
  },
};

export const customAndCopilotStreamingAndDynamicRouteInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await env.SUBJECT.fetch('https://subject.internal/__test/reset-all');
    const archives = loadArchiveMap(env);

    // 1. Custom built-in plugin: upload + streaming SSE through sval async generator.
    const customReport = await uploadPlugin(env, archives.custom!);
    assert.equal(customReport.status, 'active');

    const apiKey = await createApiKey(env, 'workerd-stream-key');
    const createCustomRes = await env.SUBJECT.fetch('https://subject.internal/api/upstreams', {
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
    assert.equal(createCustomRes.status, 201, await createCustomRes.text());

    const customChatRes = await env.SUBJECT.fetch('https://subject.internal/v1/chat/completions', {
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
    assert.equal(customChatRes.status, 200);
    const customSse = await customChatRes.text();
    assert.ok(customSse.includes('hello '), `unexpected custom SSE: ${customSse}`);
    assert.ok(customSse.includes('from workerd sval'), `unexpected custom SSE: ${customSse}`);
    assert.ok(customSse.includes('[DONE]'));

    // 2. Copilot built-in plugin: dynamic OAuth route + tool-call streaming (checkWhitespaceOverflow in sval).
    const copilotReport = await uploadPlugin(env, archives.copilot!);
    assert.equal(copilotReport.status, 'active');

    const deviceStartRes = await env.SUBJECT.fetch('https://subject.internal/api/upstreams/copilot/oauth/device-login/start', {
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
    const deviceStartText = await deviceStartRes.text();
    assert.equal(deviceStartRes.status, 200, deviceStartText);
    const deviceStart = JSON.parse(deviceStartText) as { user_code?: string };
    assert.equal(deviceStart.user_code, 'WRKD-2026');

    const createCopilotRes = await env.SUBJECT.fetch('https://subject.internal/api/upstreams', {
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
    const createCopilotText = await createCopilotRes.text();
    assert.equal(createCopilotRes.status, 201, createCopilotText);
    const createdCopilot = JSON.parse(createCopilotText) as { id: string };
    await env.SUBJECT.fetch('https://subject.internal/__test/flush-background');

    const listModelsRes = await env.SUBJECT.fetch(
      `https://subject.internal/api/upstreams/${createdCopilot.id}/list-models`,
      { method: 'POST', headers: adminHeaders() },
    );
    const listModelsText = await listModelsRes.text();
    assert.equal(listModelsRes.status, 200, listModelsText);

    const copilotChatRes = await env.SUBJECT.fetch('https://subject.internal/v1/chat/completions', {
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
    assert.equal(copilotChatRes.status, 200);
    const copilotSse = await copilotChatRes.text();
    assert.ok(copilotSse.includes('from-workerd-copilot'), `unexpected copilot SSE: ${copilotSse}`);
    assert.ok(copilotSse.includes('[DONE]'));
  },
};

export const thirdPartyPluginLazyColdStartAndLruInWorkerd = {
  async test(_ctrl: unknown, env: RunnerEnv): Promise<void> {
    await env.SUBJECT.fetch('https://subject.internal/__test/reset-all');
    const archives = loadArchiveMap(env);

    const acmeReport = await uploadPlugin(env, archives.acme!);
    assert.equal(acmeReport.status, 'active');
    const customReport = await uploadPlugin(env, archives.custom!);
    assert.equal(customReport.status, 'active');
    const ollamaReport = await uploadPlugin(env, archives.ollama!);
    assert.equal(ollamaReport.status, 'active');

    // Budget is 2: uploading 3 plugins left [custom, ollama] active and evicted acme.
    let state = await (await env.SUBJECT.fetch('https://subject.internal/__test/state?kind=acme')).json() as {
      activePlugins: string[];
      cachedModules: number;
      hasKind: boolean;
    };
    assert.deepEqual(state.activePlugins, [customReport.id, ollamaReport.id]);
    assert.equal(state.cachedModules, 2);
    assert.equal(state.hasKind, false);

    // Simulate a fresh cold-started isolate (D1/R2 still hold all 3 enabled plugins).
    await env.SUBJECT.fetch('https://subject.internal/__test/simulate-cold-start');

    // Health check must NOT load any plugin into sval.
    const healthRes = await env.SUBJECT.fetch('https://subject.internal/api/health');
    assert.equal(healthRes.status, 200);
    state = await (await env.SUBJECT.fetch('https://subject.internal/__test/state?kind=acme')).json() as typeof state;
    assert.deepEqual(state.activePlugins, []);

    // Creating an `acme` upstream lazily loads ONLY `acme` on demand.
    const createAcmeRes = await env.SUBJECT.fetch('https://subject.internal/api/upstreams', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        kind: 'acme',
        name: 'Workerd Acme',
        hue: 45,
        enabled: true,
        proxy_fallback_list: [{ id: 'direct_fetch', enabled: true }],
        config: { baseUrl: 'https://acme.workerd.test/v1', apiKey: 'sk-acme' },
        manual_models: [
          {
            upstreamModelId: 'acme-chat',
            endpoints: { openaiChatCompletions: {} },
          },
        ],
      }),
    });
    assert.equal(createAcmeRes.status, 201, await createAcmeRes.text());
    state = await (await env.SUBJECT.fetch('https://subject.internal/__test/state?kind=acme')).json() as typeof state;
    assert.deepEqual(state.activePlugins, [acmeReport.id]);
    assert.equal(state.hasKind, true);

    // Fetching blueprints for `custom` and `ollama` fills the budget (2) and evicts `acme`.
    assert.equal(
      (await env.SUBJECT.fetch('https://subject.internal/api/upstreams/blueprint?kind=custom', { headers: adminHeaders() })).status,
      200,
    );
    assert.equal(
      (await env.SUBJECT.fetch('https://subject.internal/api/upstreams/blueprint?kind=ollama', { headers: adminHeaders() })).status,
      200,
    );
    state = await (await env.SUBJECT.fetch('https://subject.internal/__test/state?kind=acme')).json() as typeof state;
    assert.deepEqual(state.activePlugins, [customReport.id, ollamaReport.id]);
    assert.equal(state.hasKind, false);

    // Data-plane request targeting `acme-chat` lazily reloads `acme` from R2 (evicting `custom`) and streams SSE!
    const apiKey = await createApiKey(env, 'workerd-acme-key');
    const chatRes = await env.SUBJECT.fetch('https://subject.internal/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'acme-chat',
        stream: true,
        messages: [{ role: 'user', content: 'hello acme' }],
      }),
    });
    assert.equal(chatRes.status, 200, `acme chat failed: ${chatRes.status}`);
    const acmeSse = await chatRes.text();
    assert.ok(acmeSse.includes('from workerd sval'), `unexpected acme SSE: ${acmeSse}`);

    state = await (await env.SUBJECT.fetch('https://subject.internal/__test/state?kind=acme')).json() as typeof state;
    assert.deepEqual(state.activePlugins, [ollamaReport.id, acmeReport.id]);
    assert.equal(state.hasKind, true);
  },
};
