import { initBackgroundSchedulerResolver } from '../../src/background.ts';
import { initGatewayRuntimeBindingsResolver, type PluginSdkAssetStore } from '../../src/bindings.ts';
import { flushBackground, trackBackground } from './background-tracker.ts';
import type { ClientSettingsOverrides, UserPreferences, WebSearchConfig } from '@floway-dev/gateway-contracts';
import { getDumpBroker, getDumpStore, initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { getRepo, initRepo, type ApiKey, type User } from '@floway-dev/gateway-repo';
import { InMemoryRepo, saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import {
  getExternalResourceFetcher,
  initEnv,
  initExternalResourceFetcher,
  initFileStore,
  initImageCacheStore,
  initSocketDial,
  type ImageCacheStore,
} from '@floway-dev/platform';
import { createInMemoryImageProcessor, MemoryFileStore } from '@floway-dev/test-utils';
import type { ProxyFallbackEntry, UpstreamRecord } from '@floway-dev/upstream';
import {
  installMockUpstreamRegistrations,
  type MockModelListItem,
} from '@floway-dev/upstream/testing';

const createInMemoryImageCacheStore = (): ImageCacheStore => {
  const entries = new Map<string, Uint8Array>();
  return {
    get: async key => entries.get(key) ?? null,
    put: async (key, value) => { entries.set(key, value); },
    sweepExpired: async () => {},
  };
};

export interface SetupOptions {
  // `null` models an unset ADMIN_KEY — the platform EnvGetter contract says
  // missing vars surface as `undefined`, which is what a fresh Node dev
  // checkout hits (`process.env.ADMIN_KEY` is unset). The `?? ''` default and
  // the raw `string` type below cannot express that state, so tests targeting
  // the "no ADMIN_KEY at all" path need this explicit third value.
  adminKey?: string | null;
  apiKey?: ApiKey;
  clientSettings?: ClientSettingsOverrides;
  // Pass `null` to start with an empty upstreams table; omit to seed a default
  // mock upstream record.
  upstream?: UpstreamRecord | null;
  webSearchConfig?: WebSearchConfig;
  userPreferences?: UserPreferences;
  pluginSdkAssets?: PluginSdkAssetStore;
}

export interface AppTestContext {
  repo: InMemoryRepo;
  adminKey: string;
  adminSession: string;
  apiKey: ApiKey;
  upstream: UpstreamRecord;
}

export interface SSEChunk {
  event?: string;
  data: string | Record<string, unknown>;
}

const processFetch = globalThis.fetch;

const TEST_UPSTREAM_TIMESTAMP = '2026-03-15T00:00:00.000Z';

export const testAdminUser: User = {
  id: 1,
  username: 'admin',
  email: null,
  passwordHash: null,
  isAdmin: true,
  createdAt: '1970-01-01T00:00:00.000Z',
  deletedAt: null,
};

// The gateway's default egress is direct_connect, whose seam is a SocketDial.
// These suites dispatch every upstream call through a mocked `globalThis.fetch`,
// so the fixtures they build pin the fetch transport explicitly — otherwise the
// mock is not on the path at all.
export const MOCKED_FETCH_EGRESS: ProxyFallbackEntry[] = [{ id: 'direct_fetch' }];

export const buildMockUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => {
  const config = {
    baseUrl: 'https://mock-upstream.example.com',
    apiKey: 'sk-mock',
    endpoints: { openaiChatCompletions: {} },
    modelsFetch: { enabled: true },
  };
  const { config: overrideConfig, ...rest } = overrides;

  return {
    id: 'up_mock',
    kind: 'custom',
    name: 'Mock Upstream',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: TEST_UPSTREAM_TIMESTAMP,
    updatedAt: TEST_UPSTREAM_TIMESTAMP,
    state: null,
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: MOCKED_FETCH_EGRESS,
    modelPrefix: null,
    hue: 210,
    ...rest,
    config: overrideConfig ?? config,
  };
};

export const mockModelsResponse = (models: readonly MockModelListItem[]) => ({
  object: 'list',
  data: models,
});

export function sseResponse(chunks: SSEChunk[], status = 200): Response {
  const text = `${chunks
    .map(chunk => {
      const lines: string[] = [];
      if (chunk.event) lines.push(`event: ${chunk.event}`);
      const data = typeof chunk.data === 'string' ? chunk.data : JSON.stringify(chunk.data);
      lines.push(`data: ${data}`);
      return lines.join('\n');
    })
    .join('\n\n')}\n\n`;

  return new Response(text, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

export function sseAnthropicMessagesResponse(response: Record<string, unknown>): Response {
  const chunks: SSEChunk[] = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          container: null, diagnostics: null, stop_details: null,
          id: response.id,
          type: response.type ?? 'message',
          role: response.role ?? 'assistant',
          content: [],
          model: response.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { ...(response.usage as Record<string, unknown>), output_tokens: 0 },
        },
      },
    },
  ];

  const blocks = response.content as Array<Record<string, unknown>>;
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      chunks.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
      if (block.text) {
        chunks.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } } });
      }
      chunks.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
    }
  });

  chunks.push({
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { container: null, stop_details: null, stop_reason: response.stop_reason ?? 'end_turn', stop_sequence: response.stop_sequence ?? null },
      usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens_details: null, server_tool_use: null, output_tokens: (response.usage as Record<string, unknown>).output_tokens as number },
    },
  });
  chunks.push({ event: 'message_stop', data: { type: 'message_stop' } });

  return sseResponse(chunks);
}

export function sseOpenAIChatCompletionsResponse(response: Record<string, unknown>): Response {
  const choice = (response.choices as Array<Record<string, unknown>>)[0];
  const message = choice.message as Record<string, unknown>;
  const id = response.id as string;
  const model = response.model as string;
  const created = response.created as number;
  const finishReason = choice.finish_reason as string;

  const baseChunk = (delta: Record<string, unknown>, withFinishReason = false) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: withFinishReason ? finishReason : null }],
  });

  const chunks: SSEChunk[] = [{ data: baseChunk({ role: message.role ?? 'assistant' }) }];
  if (message.content) {
    chunks.push({ data: baseChunk({ content: message.content }) });
  }
  chunks.push({ data: baseChunk({}, true) });
  if (response.usage) {
    chunks.push({ data: { id, object: 'chat.completion.chunk', created, model, choices: [], usage: response.usage } });
  }
  chunks.push({ data: '[DONE]' });

  return sseResponse(chunks);
}

export function sseOpenAIResponsesResponse(response: Record<string, unknown>): Response {
  return sseResponse([
    { event: 'response.created', data: { type: 'response.created', response: { ...response, status: 'in_progress', output: [], output_text: '' }, sequence_number: 0 } },
    { event: 'response.in_progress', data: { type: 'response.in_progress', response: { ...response, status: 'in_progress', output: [], output_text: '' }, sequence_number: 1 } },
    { event: 'response.completed', data: { type: 'response.completed', response, sequence_number: 2 } },
    { data: '[DONE]' },
  ]);
}

export function parseSSEText(text: string): Array<{ event: string; data: string }> {
  const blocks = text
    .split('\n\n')
    .map(block => block.trim())
    .filter(Boolean);
  return blocks.map(block => {
    let event = 'message';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7);
      if (line.startsWith('data: ')) data = line.slice(6);
    }
    return { event, data };
  });
}

export async function flushAsyncWork(): Promise<void> {
  await flushBackground();
  await new Promise(resolve => setTimeout(resolve, 0));
  await flushBackground();
}

export interface RequestableApp {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

export const createAppTestHarness = <App extends RequestableApp>(config: {
  app: App;
  onReset?: () => void;
  // Defaults to installing pure mock upstream registrations before every test.
  // Set `installDefaultMocks: false` in composition-root tests (`gateway/app`)
  // or vendor plugin tests that register real upstreams explicitly.
  installDefaultMocks?: boolean;
  refreshUpstreamModels?: (target: { upstreamId: string; version: number }, runtimeLocation: string) => Promise<unknown>;
}) => {
  const { app, onReset, installDefaultMocks = true, refreshUpstreamModels } = config;

  const setupAppTest = async (options: SetupOptions = {}): Promise<AppTestContext> => {
    if (installDefaultMocks) {
      installMockUpstreamRegistrations();
    }
    const repo = new InMemoryRepo();
    initRepo(repo);
    initExternalResourceFetcher(() => Promise.resolve(new Response(null, { status: 404 })));
    const fileStore = new MemoryFileStore();
    initFileStore(fileStore);
    initImageCacheStore(createInMemoryImageCacheStore());
    const imageProcessor = createInMemoryImageProcessor();
    installDumpStubs(initDumpStore, initDumpBroker);
    initGatewayRuntimeBindingsResolver(() => ({
      repo: getRepo(),
      fileStore,
      imageProcessor,
      externalResourceFetcher: getExternalResourceFetcher(),
      dumpStore: getDumpStore(),
      dumpBroker: getDumpBroker(),
      ...(options.pluginSdkAssets !== undefined ? { pluginSdkAssets: options.pluginSdkAssets } : {}),
    }));
    initSocketDial({
      connect: (host, port) => Promise.reject(new Error(`refused by the app-test SocketDial: ${host}:${port}`)),
      startTls: () => Promise.reject(new Error('refused by the app-test SocketDial: TLS upgrade')),
    });
    initBackgroundSchedulerResolver(_c => trackBackground);

    const adminKey = 'adminKey' in options ? options.adminKey : 'admin-test-key';
    initEnv(name => {
      if (name === 'ADMIN_KEY') return adminKey ?? undefined;
      if (name === 'NODE_ENV') return process.env.NODE_ENV;
      return '';
    });

    onReset?.();

    if (options.userPreferences !== undefined) await repo.userPreferences.save(1, options.userPreferences);
    await repo.users.save({
      id: 2,
      username: 'tester',
      email: null,
      passwordHash: null,
      isAdmin: false,
      createdAt: '2026-03-15T00:00:00.000Z',
      deletedAt: null,
    });
    await repo.accessRecords.save({
      principal: { kind: 'user', id: 2 },
      scope: { kind: 'upstreams' },
      sortOrder: 0,
      values: { 'Model.Use': true },
    });

    const apiKey: ApiKey = options.apiKey ?? {
      id: `key_${crypto.randomUUID()}`,
      userId: 2,
      name: 'Primary key',
      key: `raw_${crypto.randomUUID().replace(/-/g, '')}`,
      serverSecret: '00'.repeat(32),
      createdAt: '2026-03-15T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    };
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, options.clientSettings ?? { openaiResponsesRetentionSeconds: 30 * 24 * 60 * 60 });

    const upstream = options.upstream === undefined ? buildMockUpstreamRecord() : options.upstream;
    if (upstream !== null) {
      await saveUpstreamForTest(repo.upstreams, upstream);
    }

    if (options.webSearchConfig !== undefined) {
      await repo.webSearchConfig.save(options.webSearchConfig);
    }

    const adminSession = (await repo.sessions.create(1, null)).id;

    return { repo, adminKey: adminKey ?? '', adminSession, apiKey, upstream: upstream ?? buildMockUpstreamRecord() };
  };

  const warmModelsForTest = async (): Promise<void> => {
    if (!refreshUpstreamModels) return;
    const upstreams = await getRepo().upstreams.list();
    await Promise.allSettled(upstreams.map(async upstream =>
      await refreshUpstreamModels({ upstreamId: upstream.id, version: upstream.version }, 'TEST')));
  };

  const requestApp = async (path: string, init: RequestInit): Promise<Response> =>
    await app.request(path, init);

  const requestAppWithWarmModels = async (path: string, init: RequestInit): Promise<Response> => {
    if (globalThis.fetch !== processFetch) await warmModelsForTest();
    return await requestApp(path, init);
  };

  return { app, setupAppTest, warmModelsForTest, requestApp, requestAppWithWarmModels };
};

export const setupAppTest = createAppTestHarness({
  app: {
    request: () => {
      throw new Error('setupAppTest from @floway-dev/gateway-runtime/testing has no mounted HTTP app; use a package test-utils/app.ts harness for HTTP requests');
    },
  },
}).setupAppTest;
