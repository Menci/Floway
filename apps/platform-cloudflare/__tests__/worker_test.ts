import type { ExecutionContext } from 'hono';
import { describe, expect, test, vi } from 'vitest';

import type { CloudflareEnv } from '../src/bootstrap.ts';
import { cloudflareFetch } from '../src/fetch.ts';
import { createCloudflareWorker } from '../src/worker.ts';
import { createApp, type DataPlaneRuntime } from '@floway-dev/gateway';
import {
  createInMemoryImageProcessor,
  initEnv,
  initFetch,
  initRuntimeKind,
  initTimingSafeEqual,
  type ImageProcessor,
  type SqlDatabase,
} from '@floway-dev/platform';
import { stubUpstreamModel, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';

const makeMockRepo = (label: string, rawKey: string, modelId: string, baseUrl: string) => {
  const usageWrites: string[] = [];
  const performanceWrites: string[] = [];
  const upstream: UpstreamRecord = {
    id: `up_${label}`,
    kind: 'custom',
    name: `Upstream ${label}`,
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: {
      baseUrl,
      apiKey: `sk-${label}`,
      ingressHeadersRules: [],
      endpoints: { openaiChatCompletions: {} },
    },
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [{ id: 'direct_fetch' }],
    modelPrefix: null,
    hue: 120,
  };
  const model = stubUpstreamModel({
    id: modelId,
    upstreamModelId: modelId,
    kind: 'chat',
    endpoints: { openaiChatCompletions: {} },
  });
  const user = {
    id: 1,
    username: `user_${label}`,
    passwordHash: null,
    isAdmin: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
  };
  const apiKey = {
    id: `key_${label}`,
    userId: 1,
    name: `Key ${label}`,
    key: rawKey,
    serverSecret: '11'.repeat(32),
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };

  const repo = {
    apiKeys: {
      findByRawKey: async (key: string) => (key === rawKey ? apiKey : null),
      setLastUsedAt: async () => undefined,
    },
    users: {
      getById: async (id: number) => (id === 1 ? user : null),
    },
    modelAliases: {
      getByName: async () => null,
    },
    upstreamModels: {
      resolve: async ({ modelIds }: { modelIds: readonly string[] }) =>
        modelIds.includes(modelId)
          ? [{
              upstream: { ...upstream, version: 1 },
              model,
              matchedInputId: modelId,
              matchedForm: 'unprefixed' as const,
            }]
          : [],
    },
    groups: {
      listIdsByUserId: async () => [],
    },
    accessRecords: {
      listByPrincipals: async () => [],
    },
    upstreams: {
      getById: async (id: string) => (id === upstream.id ? { ...upstream, version: 1 } : null),
    },
    proxies: {
      list: async () => [],
    },
    proxyBackoffs: {
      listActive: async () => [],
    },
    usage: {
      record: async (entry: { model: string; upstream: string | null }) => {
        usageWrites.push(`${entry.upstream}:${entry.model}`);
      },
    },
    performance: {
      recordNeutral: async (dims: { model: string; upstream: string }) => {
        performanceWrites.push(`neutral:${dims.upstream}:${dims.model}`);
      },
      recordZeroOutputError: async (dims: { model: string; upstream: string }) => {
        performanceWrites.push(`err:${dims.upstream}:${dims.model}`);
      },
      recordSample: async (dims: { model: string; upstream: string }) => {
        performanceWrites.push(`sample:${dims.upstream}:${dims.model}`);
      },
    },
    upstreamMetrics: {
      record: async () => undefined,
    },
  } as unknown as DataPlaneRuntime['repo'];

  return { repo, usageWrites, performanceWrites };
};

const makeExecCtx = () => {
  const work: Promise<unknown>[] = [];
  let scheduledCount = 0;
  const ctx: ExecutionContext = {
    waitUntil: promise => {
      scheduledCount += 1;
      work.push(Promise.resolve(promise));
    },
    passThroughOnException: () => {},
    props: {},
  };
  const drain = async () => {
    while (work.length > 0) {
      const batch = work.splice(0, work.length);
      await Promise.all(batch);
    }
  };
  return { ctx, getScheduledCount: () => scheduledCount, drain };
};

const sseChatResponse = (id: string, model: string, text: string): Response => {
  const payload = `${[
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1700000000,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    })}`,
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1700000000,
      model,
      choices: [],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    })}`,
    'data: [DONE]',
  ].join('\n\n')}\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
};

describe('Cloudflare Worker single-app concurrent request isolation', () => {
  test('reuses one Hono app instance while isolating per-request repo and waitUntil across concurrent requests', async () => {
    initEnv(() => '');
    initRuntimeKind('cloudflare');
    initTimingSafeEqual((a, b) => a.length === b.length && a.every((byte, idx) => byte === b[idx]));
    initFetch(cloudflareFetch);

    const repoA = makeMockRepo('A', 'raw_key_A', 'model-a', 'https://upstream-a.example');
    const repoB = makeMockRepo('B', 'raw_key_B', 'model-b', 'https://upstream-b.example');
    const dbA = { __label: 'dbA' } as unknown as SqlDatabase;
    const dbB = { __label: 'dbB' } as unknown as SqlDatabase;
    const imgA: ImageProcessor = createInMemoryImageProcessor();
    const imgB: ImageProcessor = createInMemoryImageProcessor();

    let enteredA!: () => void;
    const aEntered = new Promise<void>(resolve => { enteredA = resolve; });
    let releaseA!: () => void;
    const aGate = new Promise<void>(resolve => { releaseA = resolve; });

    const createAppSpy = vi.fn(createApp);
    const worker = createCloudflareWorker({
      createGatewayApp: createAppSpy,
      bootstrap: env => ({
        db: env.DB,
        imageProcessor: env.DB === dbA ? imgA : imgB,
      }),
      createRepo: db => (db === dbA ? repoA.repo : repoB.repo),
    });

    const envA = { DB: dbA } as unknown as CloudflareEnv;
    const envB = { DB: dbB } as unknown as CloudflareEnv;
    const execA = makeExecCtx();
    const execB = makeExecCtx();

    await withMockedFetch(
      async request => {
        const url = new URL(request.url);
        if (url.hostname === 'upstream-a.example') {
          enteredA();
          // Suspend request A while request B runs through fetch() and
          // overwrites process-global initRepo(repoB).
          await aGate;
          return sseChatResponse('cmpl_a', 'model-a', 'reply:A');
        }
        if (url.hostname === 'upstream-b.example') {
          return sseChatResponse('cmpl_b', 'model-b', 'reply:B');
        }
        throw new Error(`Unhandled fetch: ${request.url}`);
      },
      async () => {
        const makeCfRequest = (rawKey: string, model: string, content: string, colo: string): Request => {
          const req = new Request('https://worker.test/v1/chat/completions', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${rawKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model, messages: [{ role: 'user', content }], stream: false }),
          });
          Object.defineProperty(req, 'cf', { value: { colo } });
          return req;
        };

        const reqAPromise = Promise.resolve(worker.fetch(makeCfRequest('raw_key_A', 'model-a', 'A', 'SJC'), envA, execA.ctx));

        await aEntered;

        const respB = await worker.fetch(makeCfRequest('raw_key_B', 'model-b', 'B', 'LAX'), envB, execB.ctx);

        expect(respB.status).toBe(200);
        expect(await respB.json()).toMatchObject({
          choices: [{ message: { content: 'reply:B' } }],
        });

        releaseA();
        const respA = await reqAPromise;
        expect(respA.status).toBe(200);
        expect(await respA.json()).toMatchObject({
          choices: [{ message: { content: 'reply:A' } }],
        });

        await Promise.all([execA.drain(), execB.drain()]);
      },
    );

    // Single Hono app instance reused across both Worker fetch invocations.
    expect(createAppSpy).toHaveBeenCalledTimes(1);

    // Request A wrote strictly to repoA and scheduled on execA, even though
    // request B ran concurrently and overwrote global initRepo(repoB).
    expect(repoA.usageWrites).toEqual(['up_A:model-a']);
    expect(repoB.usageWrites).toEqual(['up_B:model-b']);
    expect(repoA.performanceWrites).toEqual(['sample:up_A:model-a']);
    expect(repoB.performanceWrites).toEqual(['sample:up_B:model-b']);
    expect(execA.getScheduledCount()).toBeGreaterThan(0);
    expect(execB.getScheduledCount()).toBeGreaterThan(0);
  });
});
