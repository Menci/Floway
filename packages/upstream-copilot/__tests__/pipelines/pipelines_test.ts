import { afterEach, expect, it, vi } from 'vitest';

import { createCopilotPlugin } from '../../src/index.ts';
import { emptyCopilotUpstreamState, readCopilotUpstreamState } from '../../src/state.ts';
import { HttpTransportError, type Fetcher, type FetchInit, type HttpHeaders } from '@floway-dev/http';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { parseDecisionRequest } from '@floway-dev/protocols/decision';
import { createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamEntryFacts,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const GITHUB_TOKEN = 'test-github-token';
const COPILOT_TOKEN = 'test-copilot-token';

const record: UpstreamRecord = {
  id: 'copilot-test',
  kind: 'copilot',
  name: 'Copilot',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '',
  updatedAt: '',
  config: {
    githubHost: 'github.com',
    githubToken: GITHUB_TOKEN,
    user: { login: 'test', id: 1, name: null, avatar_url: '' },
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
};

const baseHeaders: HttpHeaders = [
  ['authorization', 'client-credential'],
  ['x-client-secret', 'client-value'],
];

const baseModel: UpstreamModelSnapshot = {
  id: 'claude-opus-4.7',
  upstreamModelId: 'claude-opus-4.7',
  kind: 'chat',
  limits: {},
  endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {}, openaiEmbeddings: {} },
  enabledFlags: [],
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  upstreamData: {
    rawModels: [
      { id: 'claude-opus-4.7', supported_endpoints: ['/chat/completions', '/responses', '/v1/messages', '/embeddings'] },
      { id: 'claude-opus-4.7-1m-internal', supported_endpoints: ['/v1/messages'], capabilities: { supports: { reasoning_effort: ['high'] } } },
    ],
  },
};

const base = { upstream: toUpstreamSnapshot(record), model: baseModel, 'http.headers': baseHeaders };

const replacementConfig = {
  githubHost: 'github.com',
  githubToken: 'replacement-github-token',
  user: { login: 'replacement', id: 2, name: null, avatar_url: '' },
};

const quotaHeaders = {
  'x-quota-snapshot-premium_interactions': 'ent=300&ov=0.0&ovPerm=false&rem=90.0&rst=2026-09-01T00%3A00%3A00Z&totRem=270',
};

const createTestRepo = (token = true, live = { config: record.config, version: 1 }) => {
  const state = {
    ...emptyCopilotUpstreamState(),
    copilotToken: token ? { token: COPILOT_TOKEN, expiresAt: Math.floor(Date.now() / 1000) + 3600, baseUrl: 'https://copilot.test' } : null,
  };
  let current = { ...record, state, ...live };
  const saveState = vi.fn(async (_id: string, mutate: (state: unknown, version: number) => unknown) => {
    current = { ...current, state: readCopilotUpstreamState(mutate(current.state, current.version)) };
  });
  const recordUpstreamMetric = vi.fn(async () => {});
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric,
    upstreams: { getById: async () => current, saveState },
  };
  return {
    repo,
    saveState,
    recordUpstreamMetric,
    state: () => current.state,
    incrementVersion() { current = { ...current, version: current.version + 1 }; },
    replaceConfiguration() {
      current = { ...current, config: replacementConfig, state: emptyCopilotUpstreamState(), version: current.version + 1 };
    },
  };
};

const startOperation = <Op extends UpstreamOperation>(
  repo: UpstreamRuntimeRepo,
  operation: Op,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  signal = new AbortController().signal,
) => {
  const plugin = createCopilotPlugin({ repo });
  const pipeline = plugin.pipelines[operation];
  if (pipeline === undefined) throw new Error(`Missing Copilot pipeline for ${operation}`);
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal,
    waitUntil: work => { background.push(work); },
  });
  const call = host.run(asEntry(pipeline), facts, {
    services: createTestUpstreamServices(fetcher),
  });
  return {
    host,
    call,
    background,
    cleanup() {
      try {
        host.discard(call);
      } catch {
        // Call already discarded.
      }
      host.close();
    },
  };
};

const sse = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

const bodyText = (body: FetchInit['body']): string => {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  throw new Error('Expected string or Uint8Array request body');
};

afterEach(() => {
  vi.restoreAllMocks();
});

it('refreshes credentials through the candidate fetcher and skips a stale state write', async () => {
  const testRepo = createTestRepo(false);
  const fetcher = vi.fn(async (url: string, init: FetchInit) => {
    const headers = new Headers(init.headers);
    if (url === 'https://api.github.com/copilot_internal/v2/token') {
      expect(headers.get('authorization')).toBe(`token ${GITHUB_TOKEN}`);
      testRepo.incrementVersion();
      return Response.json({ token: 'refreshed', expires_at: Math.floor(Date.now() / 1000) + 3600, endpoints: { api: 'https://copilot.test' } });
    }

    expect(url).toBe('https://copilot.test/embeddings');
    expect(headers.get('authorization')).toBe('Bearer refreshed');
    expect(headers.has('x-client-secret')).toBe(false);
    expect(headers.get('x-request-id')).toBe(headers.get('x-agent-task-id'));
    expect(bodyText(init.body)).toBe('{"model":"claude-opus-4.7","input":["text"]}');
    return Response.json({ data: [] });
  });
  const run = startOperation(testRepo.repo, 'openaiEmbeddings', {
    ...base,
    payload: { model: 'alias', input: 'text' },
  }, fetcher);

  try {
    const answer = await run.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [] } });
    expect(answer).not.toHaveProperty('usageModelKey');
    expect(answer.http).toMatchObject({ status: 200, body: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(testRepo.saveState).toHaveBeenCalledTimes(1);
    expect(testRepo.state().copilotToken).toBeNull();
  } finally {
    run.cleanup();
  }
});

it.each([false, true])('uses the candidate Copilot PAT after a config change (current token present: %s)', async hasToken => {
  const testRepo = createTestRepo(hasToken, {
    config: replacementConfig,
    version: 2,
  });
  const fetcher = vi.fn(async (url: string, init: FetchInit) => {
    const headers = new Headers(init.headers);
    if (url === 'https://api.github.com/copilot_internal/v2/token') {
      expect(headers.get('authorization')).toBe(`token ${GITHUB_TOKEN}`);
      return Response.json({
        token: 'candidate-copilot-token',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        endpoints: { api: 'https://candidate-copilot.test' },
      });
    }

    expect(url).toBe('https://candidate-copilot.test/embeddings');
    expect(headers.get('authorization')).toBe('Bearer candidate-copilot-token');
    expect(bodyText(init.body)).toBe('{"model":"claude-opus-4.7","input":["text"]}');
    return Response.json({ data: [] });
  });
  const run = startOperation(testRepo.repo, 'openaiEmbeddings', {
    ...base,
    payload: { model: 'alias', input: 'text' },
  }, fetcher);

  try {
    const answer = await run.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [] } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(testRepo.saveState).not.toHaveBeenCalled();
    expect(testRepo.state().copilotToken?.token).toBe(hasToken ? COPILOT_TOKEN : undefined);
  } finally {
    run.cleanup();
  }
});

it('selects the Anthropic context variant, normalizes beta, omits usageModelKey, and persists quota independently', async () => {
  const testRepo = createTestRepo();
  const writeStarted = Promise.withResolvers<void>();
  const writeGate = Promise.withResolvers<void>();
  const saveState = testRepo.saveState.getMockImplementation()!;
  testRepo.saveState.mockImplementation(async (...args) => {
    writeStarted.resolve();
    await writeGate.promise;
    await saveState(...args);
  });
  const run = startOperation(testRepo.repo, 'anthropicMessagesCountTokens', {
    ...base,
    'http.headers': [
      ['anthropic-beta', 'context-1m-2025-08-07'],
      ['Anthropic-Beta', 'advanced-tool-use-2025-11-20,unknown-extension'],
    ],
    payload: { model: 'alias', output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'hello' }] },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/v1/messages/count_tokens');
    expect(new Headers(init.headers).get('anthropic-beta')).toBe('advanced-tool-use-2025-11-20');
    expect(bodyText(init.body)).toContain('"model":"claude-opus-4.7-1m-internal"');
    return Response.json({ input_tokens: 7 }, { headers: quotaHeaders });
  });

  try {
    const answer = await run.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { input_tokens: 7 } });
    expect(answer).not.toHaveProperty('usageModelKey');
    await writeStarted.promise;
    expect(testRepo.saveState).toHaveBeenCalledTimes(1);
    expect(run.background).toHaveLength(1);
    expect(testRepo.state().quotaSnapshot).toBeNull();
    run.host.discard(run.call);
    writeGate.resolve();
    await Promise.all(run.background);
    expect(testRepo.state().quotaSnapshot).not.toBeNull();
    expect(testRepo.recordUpstreamMetric).toHaveBeenCalled();
  } finally {
    run.cleanup();
  }
});

it('reports detached quota write failures to waitUntil and logs without credentials while still delivering to the client', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const persistError = new Error('sqlite busy');
  const testRepo = createTestRepo();
  testRepo.saveState.mockRejectedValue(persistError);

  const run = startOperation(testRepo.repo, 'openaiEmbeddings', {
    ...base,
    payload: { model: 'alias', input: 'text' },
  }, async () => Response.json({ data: [{ embedding: [1] }] }, { headers: quotaHeaders }));

  try {
    const answer = await run.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [{ embedding: [1] }] } });
    run.host.discard(run.call);
    expect(run.background).toHaveLength(1);
    await expect(run.background[0]).rejects.toBe(persistError);

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
    expect(logged).toContain('copilot.authorize');
    expect(logged).toContain(record.id);
    expect(logged).toContain(persistError.message);
    expect(logged).not.toContain(GITHUB_TOKEN);
    expect(logged).not.toContain(COPILOT_TOKEN);
  } finally {
    run.cleanup();
  }
});

it.each(['before headers', 'during the quota CAS'])('keeps old-account quota out of the replacement configuration %s', async when => {
  const testRepo = createTestRepo();
  const dialStarted = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const writeStarted = Promise.withResolvers<void>();
  const writeGate = Promise.withResolvers<void>();
  if (when === 'during the quota CAS') {
    const saveState = testRepo.saveState.getMockImplementation()!;
    testRepo.saveState.mockImplementation(async (...args) => {
      writeStarted.resolve();
      await writeGate.promise;
      await saveState(...args);
    });
  }
  const run = startOperation(testRepo.repo, 'openaiEmbeddings', {
    ...base,
    payload: { model: 'alias', input: 'text' },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/embeddings');
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${COPILOT_TOKEN}`);
    dialStarted.resolve();
    return await response.promise;
  });

  try {
    await dialStarted.promise;
    if (when === 'before headers') testRepo.replaceConfiguration();
    response.resolve(Response.json({ data: [] }, { headers: quotaHeaders }));
    const answer = await run.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [] } });
    expect(run.background).toHaveLength(1);
    run.host.discard(run.call);
    if (when === 'during the quota CAS') {
      await writeStarted.promise;
      testRepo.replaceConfiguration();
      writeGate.resolve();
    }
    await Promise.all(run.background);
    expect(testRepo.state().quotaSnapshot).toBeNull();
    expect(testRepo.recordUpstreamMetric).not.toHaveBeenCalled();
  } finally {
    run.cleanup();
  }
});

it.each([204, 205])('preserves a bodyless Count Tokens success with status %i', async status => {
  const testRepo = createTestRepo();
  const run = startOperation(testRepo.repo, 'anthropicMessagesCountTokens', {
    ...base,
    payload: { model: 'alias', messages: [] },
  }, async url => {
    expect(url).toBe('https://copilot.test/v1/messages/count_tokens');
    return new Response(null, { status });
  });
  try {
    const answer = await run.call;
    expect(answer.http).toMatchObject({ status, body: null });
    expect(answer.outcome).toEqual({ kind: 'result', result: null });
  } finally {
    run.cleanup();
  }
});

it('remaps Copilot Count Tokens total_tokens without leaking it and rejects invalid native input_tokens', async () => {
  const testRepo = createTestRepo();

  const remapped = startOperation(testRepo.repo, 'anthropicMessagesCountTokens', {
    ...base,
    payload: { model: 'alias', messages: [] },
  }, async () => Response.json({ total_tokens: 17, vendor_field: 'retained' }));
  try {
    const answer = await remapped.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { vendor_field: 'retained', input_tokens: 17 } });
    if (answer.outcome.kind !== 'result' || answer.outcome.result === null) throw new Error('Expected result');
    expect(Object.hasOwn(answer.outcome.result, 'total_tokens')).toBe(false);
  } finally {
    remapped.cleanup();
  }

  const native = startOperation(testRepo.repo, 'anthropicMessagesCountTokens', {
    ...base,
    payload: { model: 'alias', messages: [] },
  }, async () => Response.json({ input_tokens: 4, total_tokens: 17 }));
  try {
    const answer = await native.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { input_tokens: 4, total_tokens: 17 } });
  } finally {
    native.cleanup();
  }

  for (const badBody of [
    { input_tokens: null, total_tokens: 7 },
    { input_tokens: -1, total_tokens: 17 },
    { total_tokens: -1 },
  ]) {
    const rejected = startOperation(testRepo.repo, 'anthropicMessagesCountTokens', {
      ...base,
      payload: { model: 'alias', messages: [] },
    }, async () => Response.json(badBody));
    try {
      const answer = await rejected.call;
      expect(answer.http?.status).toBe(502);
      expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
    } finally {
      rejected.cleanup();
    }
  }
});

it('rejects unavailable Anthropic fast mode before authorization with a local outcome', async () => {
  const testRepo = createTestRepo();
  const fetcher = vi.fn<Fetcher>();
  const run = startOperation(testRepo.repo, 'anthropicMessages', {
    ...base,
    payload: { model: 'alias', max_tokens: 64, messages: [], speed: 'fast' },
  }, fetcher);
  try {
    const answer = await run.call;
    expect(answer.outcome).toEqual({
      kind: 'error',
      source: 'local',
      error: { type: 'error', error: { type: 'invalid_request_error', message: "'claude-opus-4.7' does not support the `speed` parameter." } },
    });
    expect(answer.http?.status).toBe(400);
    expect(answer).not.toHaveProperty('usageModelKey');
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    run.cleanup();
  }
});

it('omits usageModelKey when authorization fails before inference even when a variant model was selected', async () => {
  const fastModel: UpstreamModelSnapshot = {
    ...baseModel,
    upstreamData: {
      rawModels: [
        { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'] },
        { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
      ],
    },
  };

  const repo403 = createTestRepo(false);
  const run403 = startOperation(repo403.repo, 'anthropicMessages', {
    ...base,
    model: fastModel,
    payload: { model: 'alias', max_tokens: 32, messages: [], speed: 'fast' },
  }, async url => {
    expect(url).toBe('https://api.github.com/copilot_internal/v2/token');
    return new Response('forbidden', { status: 403 });
  });
  try {
    const answer = await run403.call;
    expect(answer.http?.status).toBe(403);
    expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
    expect(answer).not.toHaveProperty('usageModelKey');
  } finally {
    run403.cleanup();
  }

  const repo429 = createTestRepo(false);
  const run429 = startOperation(repo429.repo, 'anthropicMessages', {
    ...base,
    model: fastModel,
    payload: { model: 'alias', max_tokens: 32, messages: [], speed: 'fast' },
  }, async () => new Response('rate limited', { status: 429 }));
  try {
    const answer = await run429.call;
    expect(answer.http?.status).toBe(429);
    expect(answer).not.toHaveProperty('usageModelKey');
  } finally {
    run429.cleanup();
  }
});

it('selects the Anthropic fast variant and reports speed on the initial usage', async () => {
  const testRepo = createTestRepo();
  const model: UpstreamModelSnapshot = {
    ...baseModel,
    upstreamData: {
      rawModels: [
        { id: 'claude-opus-4.7', supported_endpoints: ['/v1/messages'] },
        { id: 'claude-opus-4.7-fast', supported_endpoints: ['/v1/messages'] },
      ],
    },
  };
  const run = startOperation(testRepo.repo, 'anthropicMessages', {
    ...base,
    model,
    payload: { model: 'alias', max_tokens: 32, messages: [], speed: 'fast' },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/v1/messages');
    expect(bodyText(init.body)).toBe('{"model":"claude-opus-4.7-fast","max_tokens":32,"messages":[],"stream":true}');
    return sse([
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fast","type":"message","role":"assistant","content":[],"model":"claude-opus-4.7-fast","usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(''));
  });
  try {
    const answer = await run.call;
    expect(answer.usageModelKey).toBe('claude-opus-4.7-fast');
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Anthropic Messages stream');
    const items = [];
    for await (const item of run.host.read(answer.outcome.stream)) items.push(item);
    expect(items[0]).toMatchObject({ ok: true, value: { type: 'message_start', message: { usage: { speed: 'fast' } } } });
    expect(items[1]).toMatchObject({ ok: true, value: { type: 'message_delta', usage: { output_tokens: 7 } } });
    expect(items[1]).not.toHaveProperty('value.usage.speed');
    expect(items[2]).toMatchObject({ ok: true, value: { type: 'message_stop' } });
  } finally {
    run.cleanup();
  }
});

it('maps the Copilot context-window error to the Anthropic compaction trigger', async () => {
  const testRepo = createTestRepo();
  const run = startOperation(testRepo.repo, 'anthropicMessages', {
    ...base,
    payload: { model: 'alias', max_tokens: 32, messages: [] },
  }, async () => new Response('Request body is too large for model context window', {
    status: 413,
    headers: { 'x-upstream': 'test' },
  }));
  try {
    const answer = await run.call;
    expect(answer.http).toMatchObject({
      status: 400,
      headers: expect.arrayContaining([['content-type', 'application/json'], ['x-upstream', 'test']]),
      body: null,
    });
    expect(answer.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { message: PROMPT_TOO_LONG_MESSAGE } },
    });
  } finally {
    run.cleanup();
  }
});

it('finishes chat at native EOF and renders an excessive tool whitespace error as a stream item', async () => {
  const testRepo = createTestRepo();
  const request = { ...base, payload: { model: 'alias', messages: [] } };
  const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'alias', choices: [] };
  const normal = startOperation(testRepo.repo, 'openaiChatCompletions', request, async () => sse(`data: ${JSON.stringify(chunk)}\n\n`));
  try {
    const answer = await normal.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
    const cursor = normal.host.read(answer.outcome.stream);
    expect((await cursor.next()).value).toEqual({ ok: true, value: chunk });
    expect((await cursor.next()).done).toBe(true);
  } finally {
    normal.cleanup();
  }

  const malformed = {
    ...chunk,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '\t'.repeat(21) } }] }, finish_reason: null }],
  };
  const guarded = startOperation(testRepo.repo, 'openaiChatCompletions', request, async () => sse(`data: ${JSON.stringify(malformed)}\n\ndata: [DONE]\n\n`));
  try {
    const guardedAnswer = await guarded.call;
    if (guardedAnswer.outcome.kind !== 'stream') throw new Error('Expected guarded Chat Completions stream');
    const badCursor = guarded.host.read(guardedAnswer.outcome.stream);
    expect((await badCursor.next()).value).toMatchObject({ ok: false, error: { kind: 'protocol' } });
    expect((await badCursor.next()).done).toBe(true);
    guarded.host.discard(guarded.call);
    await Promise.all(guarded.background);
  } finally {
    guarded.cleanup();
  }
});

it('unwinds DeepSeek after Kimi on dual-flagged Chat Completions responses so DeepSeek cached tokens win', async () => {
  const testRepo = createTestRepo();
  const dualFlagModel: UpstreamModelSnapshot = {
    ...baseModel,
    enabledFlags: ['vendor-deepseek', 'vendor-kimi'],
  };
  const chunk = {
    id: 'dual-flag',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'alias',
    choices: [],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      cached_tokens: 12,
      prompt_cache_hit_tokens: 45,
    },
  };
  const run = startOperation(testRepo.repo, 'openaiChatCompletions', {
    ...base,
    model: dualFlagModel,
    payload: { model: 'alias', messages: [{ role: 'user', content: 'hi' }] },
  }, async () => sse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));

  try {
    const answer = await run.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
    const items = [];
    for await (const item of run.host.read(answer.outcome.stream)) items.push(item);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ok: true,
      value: {
        usage: {
          prompt_tokens_details: { cached_tokens: 45 },
        },
      },
    });
  } finally {
    run.cleanup();
  }
});

it('preserves ordinary error bodies and distinguishes transport, abort and panic', async () => {
  const testRepo = createTestRepo();
  const request = { ...base, payload: { model: 'alias', input: 'text' } };

  const httpFailure = startOperation(testRepo.repo, 'openaiEmbeddings', request, async () => new Response('upstream says no', {
    status: 429,
    headers: { 'retry-after': '32' },
  }));
  try {
    const httpAnswer = await httpFailure.call;
    expect(httpAnswer.http).toMatchObject({ status: 429, headers: expect.arrayContaining([['retry-after', '32']]), body: null });
    expect(httpAnswer.outcome).toMatchObject({ kind: 'error', source: 'upstream', error: { error: { message: 'upstream says no' } } });
  } finally {
    httpFailure.cleanup();
  }

  const failed = startOperation(testRepo.repo, 'openaiEmbeddings', request, async () => {
    throw new HttpTransportError('broken dial');
  });
  try {
    const failedAnswer = await failed.call;
    expect(failedAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'upstream' } });
  } finally {
    failed.cleanup();
  }

  const abortedFetcher = vi.fn<Fetcher>();
  const cancelled = startOperation(testRepo.repo, 'openaiEmbeddings', request, abortedFetcher, AbortSignal.abort(new Error('stop')));
  try {
    const cancelledAnswer = await cancelled.call;
    expect(cancelledAnswer).toMatchObject({ http: null, outcome: { kind: 'error', source: 'local' } });
    expect(cancelledAnswer).not.toHaveProperty('usageModelKey');
    expect(abortedFetcher).not.toHaveBeenCalled();
  } finally {
    cancelled.cleanup();
  }

  const panic = new TypeError('unexpected fetcher defect');
  const broken = startOperation(testRepo.repo, 'openaiEmbeddings', request, async () => { throw panic; });
  try {
    await expect(broken.call).rejects.toBe(panic);
  } finally {
    broken.cleanup();
  }
});

it('runs Responses compact over the trigger turn and protects opaque item identity', async () => {
  const testRepo = createTestRepo();
  const run = startOperation(testRepo.repo, 'openaiResponsesCompact', {
    ...base,
    payload: {
      model: 'alias',
      input: [{ role: 'user', type: 'message', content: [{ type: 'input_text', text: 'keep me' }] }],
      service_tier: 'priority',
      store: true,
    },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/responses');
    expect(bodyText(init.body)).toBe('{"model":"claude-opus-4.7","input":[{"role":"user","type":"message","content":[{"type":"input_text","text":"keep me"}]},{"type":"compaction_trigger"}],"stream":false}');
    return Response.json({
      id: 'resp_test',
      object: 'response',
      output: [{ id: 'upstream-compaction-id', type: 'compaction', encrypted_content: 'upstream-encrypted' }],
    });
  });

  try {
    const answer = await run.call;
    expect(answer.outcome).toMatchObject({
      kind: 'result',
      result: {
        object: 'response.compaction',
        output: [
          { type: 'message', content: [{ type: 'input_text', text: 'keep me' }] },
          { type: 'compaction' },
        ],
      },
    });
    if (answer.outcome.kind !== 'result') throw new Error('Expected compact result');
    expect(answer.outcome.result.output[1]).not.toMatchObject({ id: 'upstream-compaction-id' });
    expect(answer.outcome.result.output[1]).not.toMatchObject({ encrypted_content: 'upstream-encrypted' });
  } finally {
    run.cleanup();
  }
});

it('selects the Responses fast wire lane without forwarding the service tier field', async () => {
  const testRepo = createTestRepo();
  const model: UpstreamModelSnapshot = {
    ...baseModel,
    id: 'gpt-test',
    upstreamModelId: 'gpt-test',
    upstreamData: {
      rawModels: [
        { id: 'gpt-test', supported_endpoints: ['/responses'] },
        { id: 'gpt-test-fast', supported_endpoints: ['/responses'] },
      ],
    },
  };
  const run = startOperation(testRepo.repo, 'openaiResponses', {
    ...base,
    model,
    payload: { model: 'alias', input: [], service_tier: 'priority' },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/responses');
    expect(bodyText(init.body)).toBe('{"model":"gpt-test-fast","input":[],"stream":true}');
    return sse('data: {"type":"response.completed","response":{"id":"resp_fast","status":"completed","output":[],"service_tier":"priority"}}\n\n');
  });
  try {
    const answer = await run.call;
    expect(answer.usageModelKey).toBe('gpt-test-fast');
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Responses stream');
    const items = [];
    for await (const item of run.host.read(answer.outcome.stream)) items.push(item);
    expect(items.at(-1)).toMatchObject({ ok: true, value: { type: 'response.completed' } });
    expect(items.every(item => item.ok)).toBe(true);
  } finally {
    run.cleanup();
  }
});

it('decides image generations stream vs result strictly from payload.stream rather than response content-type', async () => {
  const testRepo = createTestRepo();
  const model: UpstreamModelSnapshot = {
    ...baseModel,
    id: 'gpt-image-1',
    upstreamModelId: 'gpt-image-1',
    kind: 'image',
    endpoints: { openaiImagesGenerations: {} },
    upstreamData: { rawModels: [{ id: 'gpt-image-1', supported_endpoints: ['/v1/images/generations'] }] },
  };

  // stream: true + SSE -> stream succeeds
  const streamOk = startOperation(testRepo.repo, 'openaiImagesGenerations', {
    ...base,
    model,
    payload: { model: 'alias', prompt: 'draw a cat', stream: true },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/v1/images/generations');
    expect(bodyText(init.body)).toBe('{"model":"gpt-image-1","prompt":"draw a cat","stream":true}');
    return sse('event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"AAAA"}\n\n');
  });
  try {
    const answer = await streamOk.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected image generation stream');
    const items = [];
    for await (const item of streamOk.host.read(answer.outcome.stream)) items.push(item);
    expect(items).toEqual([{
      ok: true,
      value: { eventName: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: 'AAAA' } },
    }]);
  } finally {
    streamOk.cleanup();
  }

  // stream: true + application/json -> 502 error (does NOT silently parse as JSON result)
  const streamMismatch = startOperation(testRepo.repo, 'openaiImagesGenerations', {
    ...base,
    model,
    payload: { model: 'alias', prompt: 'draw a cat', stream: true },
  }, async () => Response.json({ data: [{ b64_json: 'AAAA' }] }));
  try {
    const answer = await streamMismatch.call;
    expect(answer.http?.status).toBe(502);
    expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
  } finally {
    streamMismatch.cleanup();
  }

  // stream omitted + JSON -> result succeeds
  const resultOk = startOperation(testRepo.repo, 'openaiImagesGenerations', {
    ...base,
    model,
    payload: { model: 'alias', prompt: 'draw a cat' },
  }, async () => Response.json({ data: [{ b64_json: 'BBBB' }] }));
  try {
    const answer = await resultOk.call;
    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [{ b64_json: 'BBBB' }] } });
  } finally {
    resultOk.cleanup();
  }

  // stream: false + text/event-stream -> 502 error (does NOT sniff content-type to stream)
  const resultMismatch = startOperation(testRepo.repo, 'openaiImagesGenerations', {
    ...base,
    model,
    payload: { model: 'alias', prompt: 'draw a cat', stream: false },
  }, async () => sse('event: image_generation.completed\ndata: {"type":"image_generation.completed"}\n\n'));
  try {
    const answer = await resultMismatch.call;
    expect(answer.http?.status).toBe(502);
    expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
  } finally {
    resultMismatch.cleanup();
  }
});

it('forwards image edits as multipart uploads and JSON references and decides stream vs result strictly from parameters.stream', async () => {
  const testRepo = createTestRepo();
  const model: UpstreamModelSnapshot = {
    ...baseModel,
    id: 'test-image',
    upstreamModelId: 'test-image',
    kind: 'image',
    endpoints: { openaiImagesEdits: {} },
    upstreamData: { rawModels: [{ id: 'test-image', supported_endpoints: ['/v1/images/edits'] }] },
  };
  const uploadInput = { type: 'upload' as const, file: { name: 'image.png', mediaType: 'image/png', bytes: new Uint8Array([0x89, 0x50]) } };

  const uploaded = startOperation(testRepo.repo, 'openaiImagesEdits', {
    ...base,
    model,
    payload: { images: [uploadInput], parameters: { prompt: 'change it' } },
  }, async (url, init) => {
    expect(url).toBe('https://copilot.test/v1/images/edits');
    const body = init.body;
    if (!(body instanceof Uint8Array)) throw new Error('Expected multipart bytes');
    const form = await new Response(new Uint8Array(body), { headers: new Headers(init.headers) }).formData();
    expect(form.get('prompt')).toBe('change it');
    expect(form.get('model')).toBe('test-image');
    const image = form.get('image');
    if (!(image instanceof File)) throw new Error('Expected image upload');
    expect(image.name).toBe('image.png');
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50]));
    return Response.json({ data: [] });
  });
  try {
    const uploadedAnswer = await uploaded.call;
    expect(uploadedAnswer.outcome).toEqual({ kind: 'result', result: { data: [] } });
  } finally {
    uploaded.cleanup();
  }

  // Multipart string stream: 'true' + SSE -> stream succeeds
  const streamMultipart = startOperation(testRepo.repo, 'openaiImagesEdits', {
    ...base,
    model,
    payload: { images: [uploadInput], parameters: { prompt: 'change it', stream: 'true' } },
  }, async () => sse('event: image_edit.completed\ndata: {"type":"image_edit.completed","b64_json":"CCCC"}\n\n'));
  try {
    const answer = await streamMultipart.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected image edit stream');
    const items = [];
    for await (const item of streamMultipart.host.read(answer.outcome.stream)) items.push(item);
    expect(items).toEqual([{
      ok: true,
      value: { eventName: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: 'CCCC' } },
    }]);
  } finally {
    streamMultipart.cleanup();
  }

  // Boolean stream: true + JSON 200 -> 502 error
  const streamJsonMismatch = startOperation(testRepo.repo, 'openaiImagesEdits', {
    ...base,
    model,
    payload: { images: [uploadInput], parameters: { prompt: 'change it', stream: true } },
  }, async () => Response.json({ data: [] }));
  try {
    const answer = await streamJsonMismatch.call;
    expect(answer.http?.status).toBe(502);
    expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
  } finally {
    streamJsonMismatch.cleanup();
  }

  // Non-streaming + SSE 200 -> 502 error (never sniffs content-type)
  const resultSseMismatch = startOperation(testRepo.repo, 'openaiImagesEdits', {
    ...base,
    model,
    payload: { images: [uploadInput], parameters: { prompt: 'change it', stream: false } },
  }, async () => sse('event: image_edit.completed\ndata: {"type":"image_edit.completed"}\n\n'));
  try {
    const answer = await resultSseMismatch.call;
    expect(answer.http?.status).toBe(502);
    expect(answer.outcome).toMatchObject({ kind: 'error', source: 'upstream' });
  } finally {
    resultSseMismatch.cleanup();
  }

  const referenced = startOperation(testRepo.repo, 'openaiImagesEdits', {
    ...base,
    model,
    payload: {
      images: [{ type: 'reference', reference: { image_url: 'https://example.test/image.png' } }],
      parameters: { prompt: 'change it' },
    },
  }, async (_url, init) => {
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(bodyText(init.body)).toContain('"image_url":"https://example.test/image.png"');
    return Response.json({ error: { message: 'external image URLs are not supported' } }, { status: 400 });
  });
  try {
    const referencedAnswer = await referenced.call;
    expect(referencedAnswer.outcome).toEqual({
      kind: 'error',
      source: 'upstream',
      error: { error: { message: 'external image URLs are not supported' } },
    });
  } finally {
    referenced.cleanup();
  }
});

it('preserves native and cross-dialect Decision response bytes for metering and validation', async () => {
  const testRepo = createTestRepo();
  const model: UpstreamModelSnapshot = {
    ...baseModel,
    id: 'microsoft-decision-1',
    upstreamModelId: 'microsoft-decision-1',
    kind: 'decision',
    endpoints: { decision: {} },
    decisionTarget: { protocol: 'typesafe-systemone' },
    upstreamData: { rawModels: [{ id: 'microsoft-decision-1', supported_endpoints: ['/v1/systemone'] }] },
  };
  const { request } = parseDecisionRequest('typesafe-systemone', {
    model: 'alias',
    state: 'The API returns 500 on every call.',
    questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { engineering: 'Bugs', billing: 'Charges' } } },
  });
  const fetcher = (reply: string): Fetcher => async (url, init) => {
    expect(url).toBe('https://copilot.test/v1/systemone');
    expect(bodyText(init.body)).toContain('"model":"microsoft-decision-1"');
    return new Response(reply);
  };

  const nativeBody = 'unrecognized upstream content';
  const native = startOperation(testRepo.repo, 'decision', { ...base, model, payload: request }, fetcher(nativeBody));
  try {
    const nativeAnswer = await native.call;
    expect(nativeAnswer.outcome).toEqual({ kind: 'result', result: new TextEncoder().encode(nativeBody) });
  } finally {
    native.cleanup();
  }

  const crossDialectBody = '{ "answers": null, "usage": { "input_tokens": 37 } }';
  const translated = startOperation(testRepo.repo, 'decision', {
    ...base,
    model,
    payload: { ...request, sourceProtocol: 'openai-decisions' },
  }, fetcher(crossDialectBody));
  try {
    const translatedAnswer = await translated.call;
    expect(translatedAnswer).toMatchObject({
      http: { status: 200, body: null },
      outcome: { kind: 'result', result: new TextEncoder().encode(crossDialectBody) },
    });
  } finally {
    translated.cleanup();
  }
});

it('applies the operator-selected Mistral wire schema before the Copilot dial', async () => {
  const testRepo = createTestRepo();
  const run = startOperation(testRepo.repo, 'openaiChatCompletions', {
    ...base,
    model: { ...baseModel, enabledFlags: ['vendor-mistral'] },
    payload: {
      model: 'alias',
      messages: [{ role: 'user', content: 'hello' }],
      max_completion_tokens: 60,
      metadata: { trace_id: 'gateway-only' },
    },
  }, async (_url, init) => {
    expect(bodyText(init.body)).toBe('{"model":"claude-opus-4.7","messages":[{"role":"user","content":"hello","copilot_cache_control":{"type":"ephemeral"}}],"max_tokens":60,"stream":true}');
    return sse('data: [DONE]\n\n');
  });
  try {
    const answer = await run.call;
    if (answer.outcome.kind !== 'stream') throw new Error('Expected Chat Completions stream');
    expect((await run.host.read(answer.outcome.stream).next()).done).toBe(true);
  } finally {
    run.cleanup();
  }
});
