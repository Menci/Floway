import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  buildCustomUpstreamRecord,
  flushAsyncWork,
  requestApp,
  setupAppTest,
  sseAnthropicMessagesResponse,
  sseResponse,
} from './test-utils/app.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { saveUpstreamForTest, seedModelsCache } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamModel } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

type Repo = Awaited<ReturnType<typeof setupAppTest>>['repo'];

const model = (id: string, endpoints: UpstreamModel['endpoints'], rest: Partial<UpstreamModel> = {}): UpstreamModel =>
  stubUpstreamModel({ id, upstreamModelId: id, kind: 'generation', endpoints, ...rest });

const MODELS = [
  model('chat', { openaiChatCompletions: {} }),
  model('claude', { anthropicMessages: {} }),
  model('painter', { openaiImagesGenerations: {} }),
  model('retoucher', { openaiImagesEdits: {} }),
  model('embedder', { openaiEmbeddings: {} }, { kind: 'embedding' }),
  model('ranker', { rerank: {} }, { kind: 'rerank', rerankTarget: { protocol: 'cohere-v2' } }),
  model('listener', { openaiAudioTranscriptions: {} }, { kind: 'transcription' }),
];

let repo: Repo;
let session: string;
let apiKey: string;

const saveUpstream = async (id: string, name: string, models: readonly UpstreamModel[], enabled = false) => {
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    id,
    name,
    enabled,
    disabledPublicModelIds: ['chat'],
    config: {
      baseUrl: 'https://up.example.com',
      apiKey: 'upstream-key',
      endpoints: { openaiChatCompletions: {} },
      ingressHeadersRules: [],
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  }));
  const { version } = (await repo.upstreams.getById(id))!;
  await seedModelsCache(repo.upstreams, id, { version, revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now(), models: [...models] });
};

beforeEach(async () => {
  const context = await setupAppTest({ upstream: null });
  repo = context.repo;
  session = context.adminSession;
  apiKey = context.apiKey.key;
  await saveUpstream('up_a', 'Up', MODELS);
});

const send = (method: string, path: string, body?: unknown, init: RequestInit = {}) => requestApp(path, {
  method,
  headers: { 'content-type': 'application/json', 'x-floway-session': session },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  ...init,
});

const tryIt = (id: string, kind: string, init?: RequestInit) => send('POST', '/api/upstreams/up_a/trial', { model: id, kind }, init);

// What is told of a model when the upstream answers so, and what it was asked.
const trial = async (id: string, kind: string, answer: Response | Error) => {
  const asked: { path: string; authorization: string | null; body: string }[] = [];
  const told = await withMockedFetch(async request => {
    asked.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    });
    if (answer instanceof Error) throw answer;
    return answer;
  }, async () => {
    const response = await tryIt(id, kind);
    expect(response.status).toBe(200);
    return await response.json() as { durationMs: number };
  });
  expect(asked).toHaveLength(1);
  const { durationMs, ...rest } = told;
  expect(durationMs).toBeGreaterThanOrEqual(0);
  return { told: rest, asked: asked[0]! };
};

const delta = (fields: object) => ({
  data: { id: '1', object: 'chat.completion.chunk', created: 1, model: 'chat', choices: [{ index: 0, delta: fields, finish_reason: null }] },
});

const ALIVE = { ok: true, status: 200, error: null };

describe('a chat', () => {
  const chat = async (answer: Response | Error) => (await trial('chat', 'generation', answer)).told;

  test('is alive once it says something', async () => {
    const { asked, told } = await trial('chat', 'generation', sseResponse([
      delta({ role: 'assistant', content: '' }),
      delta({ content: 'OK' }),
      { data: '[DONE]' },
    ]));
    expect(told).toEqual(ALIVE);
    expect(asked.path).toBe('/v1/chat/completions');
    expect(asked.authorization).toBe('Bearer upstream-key');
    expect(asked.body).toContain('Reply with OK.');
  });

  test('that says nothing is not', async () => {
    expect(await chat(sseResponse([delta({ role: 'assistant', content: '' }), { data: '[DONE]' }])))
      .toEqual({ ok: false, status: 200, error: 'The response ended without any output.' });
  });

  test('tells what the upstream refused it with', async () => {
    expect(await chat(jsonResponse({ error: { message: 'bad key', type: 'auth' } }, 401)))
      .toEqual({ ok: false, status: 401, error: 'bad key' });
    expect(await chat(new Response('<h1>down</h1>', { status: 503, headers: { 'content-type': 'text/html' } })))
      .toEqual({ ok: false, status: 503, error: '<h1>down</h1>' });
  });

  test('tells what broke it off', async () => {
    expect(await chat(sseResponse([{ data: { error: { message: 'overloaded' } } }])))
      .toMatchObject({ ok: false, error: 'overloaded' });
  });

  test('tells why there was no response', async () => {
    expect(await chat(new TypeError('fetch failed', { cause: new Error('connection refused') })))
      .toEqual({ ok: false, status: null, error: 'fetch failed: connection refused' });
  });

  test('stops the upstream at its first output', async () => {
    let cancelled = false;
    const told = await chat(new Response(new ReadableStream({
      start: controller => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: 'OK' }).data)}\n\n`)),
      cancel: () => { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    expect(told).toEqual(ALIVE);
    await flushAsyncWork();
    expect(cancelled).toBe(true);
  });
});

test.each([
  ['claude', 'generation', '/v1/messages', 'Reply with OK.', () => sseAnthropicMessagesResponse({
    id: 'm', model: 'claude', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 1, output_tokens: 1 },
  })],
  ['embedder', 'embedding', '/v1/embeddings', '"OK"', () => jsonResponse({
    object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.5] }], model: 'embedder', usage: { prompt_tokens: 1, total_tokens: 1 },
  })],
  ['ranker', 'rerank', '/v2/rerank', '"fruit"', () => jsonResponse({
    id: 'r', results: [{ index: 0, relevance_score: 0.9 }], meta: { billed_units: { search_units: 1 } },
  })],
  ['painter', 'generation', '/v1/images/generations', 'A black dot', () => jsonResponse({ created: 1, data: [{ b64_json: 'AA==' }] })],
  ['listener', 'transcription', '/v1/audio/transcriptions', 'silence.wav', () => jsonResponse({ text: '' })],
])('%s is asked for what it does', async (id, kind, path, content, answer) => {
  const { asked, told } = await trial(id, kind, answer());
  expect(told).toEqual(ALIVE);
  expect(asked.path).toBe(path);
  expect(asked.body).toContain(content);
});

test.each([
  ['embedder', 'embedding', () => jsonResponse({ error: { message: 'no quota' } }), 'no quota'],
  ['painter', 'generation', () => jsonResponse({ data: [] }), '{"data":[]}'],
  ['listener', 'transcription', () => new Response('<h1>Sign in</h1>', { headers: { 'content-type': 'text/html' } }), '<h1>Sign in</h1>'],
])('%s is not alive for a status of success alone', async (id, kind, answer, text) => {
  expect((await trial(id, kind, answer())).told).toEqual({ ok: false, status: 200, error: `The response has no output: ${text}` });
});

describe('an upstream that does not answer', () => {
  afterEach(() => vi.useRealTimers());

  // Resolves once the upstream has been asked, with how to wait for its abort.
  const silent = (run: (asked: Promise<Request>) => Promise<void>) => {
    const asked = Promise.withResolvers<Request>();
    return withMockedFetch(request => new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason as Error));
      asked.resolve(request);
    }), () => run(asked.promise));
  };

  test('is given up on after a while', async () => {
    await silent(async asked => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const response = tryIt('chat', 'generation');
      const request = await asked;
      await vi.advanceTimersByTimeAsync(59_000);
      expect(request.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await (await response).json()).toMatchObject({ ok: false, status: null, error: 'No answer within 60 seconds.' });
      expect(request.signal.aborted).toBe(true);
    });
  });

  test('is not asked any longer when the operator leaves', async () => {
    await silent(async asked => {
      const operator = new AbortController();
      const response = tryIt('chat', 'generation', { signal: operator.signal });
      const request = await asked;
      operator.abort();
      await response;
      expect(request.signal.aborted).toBe(true);
    });
  });
});

test('trials leave no record, unlike the requests of clients', async () => {
  const vectors = () => jsonResponse({
    object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.5] }], model: 'embedder', usage: { prompt_tokens: 1, total_tokens: 1 },
  });
  const records = async () => {
    await flushAsyncWork();
    return [(await repo.usage.listAll()).length, (await repo.performance.listAll()).length];
  };

  await trial('chat', 'generation', sseResponse([delta({ content: 'OK' }), { data: '[DONE]' }]));
  await trial('chat', 'generation', jsonResponse({ error: { message: 'bad key' } }, 401));
  await trial('embedder', 'embedding', vectors());
  expect(await records()).toEqual([0, 0]);

  await saveUpstream('up_a', 'Up', MODELS, true);
  const headers = { 'content-type': 'application/json', 'x-api-key': apiKey };
  const response = await withMockedFetch(vectors, async () => await send('POST', '/v1/embeddings', { model: 'embedder', input: 'OK' }, { headers }));
  expect(response.status).toBe(200);
  await response.text();
  expect(await records()).toEqual([1, 1]);
});

interface Listed {
  id: string;
  name: string;
  enabled: boolean;
  models: { id: string; enabled: boolean; trial: string | null }[];
  representative: number | null;
}

const list = async (init?: RequestInit) => {
  const response = await send('GET', '/api/upstreams/trial-models', undefined, init);
  expect(response.status).toBe(200);
  return await response.json() as Listed[];
};

test('lists what can be tried', async () => {
  const upstreams = await list();
  expect(upstreams).toMatchObject([{ id: 'up_a', name: 'Up', enabled: false }]);
  expect(upstreams[0]!.models.map(({ enabled, id, trial: kind }) => [id, kind, enabled])).toEqual([
    ['embedder', 'embedding', true],
    ['chat', 'chat', false],
    ['claude', 'chat', true],
    ['painter', 'image', true],
    ['retoucher', null, true],
    ['ranker', 'rerank', true],
    ['listener', 'transcription', true],
  ]);
});

test('the model asked most in the last week stands for its upstream', async () => {
  vi.setSystemTime('2027-01-15T08:00:00.000Z');
  try {
    const representative = async () => {
      const [upstream] = await list();
      return upstream!.models[upstream!.representative!]!.id;
    };
    const asked = (id: string, hour: string, requests: number) =>
      repo.usage.record({ keyId: 'key', model: id, upstream: 'up_a', hour, pricingSelector: {}, requests, metrics: [] });

    // The first that is enabled and chats, until others are asked for.
    expect(await representative()).toBe('claude');
    await asked('ranker', '2027-01-15T07', 2);
    expect(await representative()).toBe('ranker');
    // Neither an image nor a disabled model stands for it, nor what was asked long ago.
    await asked('painter', '2027-01-15T07', 9);
    await asked('chat', '2027-01-15T07', 9);
    await asked('claude', '2027-01-08T07', 9);
    expect(await representative()).toBe('ranker');
    await asked('claude', '2027-01-08T08', 9);
    expect(await representative()).toBe('claude');
  } finally {
    vi.useRealTimers();
  }
});

test('refuses what cannot be tried', async () => {
  expect((await tryIt('retoucher', 'generation')).status).toBe(400);
  expect((await tryIt('chat', 'embedding')).status).toBe(404);
  expect((await send('POST', '/api/upstreams/nobody/trial', { model: 'chat', kind: 'generation' })).status).toBe(404);
});

test('others try only the upstreams that they may edit', async () => {
  await saveUpstream('up_b', 'Other', MODELS);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: 2 },
    scope: { kind: 'upstream', upstreamId: 'up_b' },
    sortOrder: 1,
    values: { 'Upstream.View': true, 'Upstream.Edit': 'models' },
  });
  const headers = { 'content-type': 'application/json', 'x-floway-session': (await repo.sessions.create(2)).id };
  expect((await list({ headers })).map(({ id }) => id)).toEqual(['up_b']);
  expect((await tryIt('chat', 'generation', { headers })).status).toBe(404);
});
