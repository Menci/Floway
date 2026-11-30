import { afterEach, expect, test, vi } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { createAuthorizeAndRetryStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/authorize-and-retry.ts';
import { parseClaudeCodeQuotaHeaders } from '../../../../../src/quota.ts';
import { createClaudeCodeService } from '../../../../../src/service.ts';
import { readClaudeCodeUpstreamState, type ClaudeCodeAccountCredential } from '../../../../../src/state.ts';
import { getHeader, HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type ProducerScope, type Secret } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';
import { createResponseCanary, stubUpstreamModel } from '@floway-dev/test-utils';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstreamId = 'up_cc_auth';
const modelId = 'claude-sonnet-4-5-20250929';
const model = toUpstreamModelSnapshot(stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: modelId,
  endpoints: { anthropicMessages: {} },
}));

const makeAccount = (overrides: Partial<ClaudeCodeAccountCredential> = {}): ClaudeCodeAccountCredential => ({
  accountUuid: 'acc-auth-1',
  tokenKind: 'oauth',
  refreshToken: 'rt_secret_v1',
  state: 'active',
  stateUpdatedAt: '2026-01-01T00:00:00Z',
  accessToken: {
    token: 'at_secret_cached',
    expiresAt: Date.now() + 60 * 60 * 1000,
    refreshedAt: '2026-01-01T00:00:00Z',
  },
  quotaSnapshot: null,
  usageProbeSnapshot: null,
  ...overrides,
} as ClaudeCodeAccountCredential);

const makeRecord = (account: ClaudeCodeAccountCredential): UpstreamRecord => ({
  id: upstreamId,
  kind: 'claude-code',
  name: 'Claude Code',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: {
    accounts: [{
      email: null,
      accountUuid: account.accountUuid,
      organizationUuid: null,
      subscriptionType: 'max',
      rateLimitTier: null,
    }],
  },
  state: { accounts: [account] },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const createHarness = (options: {
  account?: ClaudeCodeAccountCredential;
  oauthFetcher?: Fetcher;
  beforeSaveState?: () => Promise<void>;
  onAttempt: (
    facts: { readonly 'http.headers': HttpHeaders; readonly 'http.body': Uint8Array | null },
    scope: ProducerScope<UpstreamServices>,
  ) => Promise<{ http: HttpResponseFact | null }>;
  onAttemptCount?: () => void;
}) => {
  let current = makeRecord(options.account ?? makeAccount());
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...current, version: 1 }),
      saveState: async (_id, mutate) => {
        await options.beforeSaveState?.();
        current = { ...current, state: mutate(current.state, 1) };
      },
    },
  };
  const service = createClaudeCodeService(() => repo);
  const stage = createAuthorizeAndRetryStage(service);
  const canary = createResponseCanary(claudeCodeMessagesFacts);

  const ending = canary.space.defineStage({
    name: 'test.http',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: {
      provides: { http: required<HttpResponseFact | null>() },
    },
    async execute(facts, scope) {
      options.onAttemptCount?.();
      return await options.onAttempt(facts, scope);
    },
  });

  const pipeline = canary.space.compose('test.authorize-and-retry', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [canary.strip, stage, canary.inject],
    ending,
  });

  const controller = new AbortController();
  const background: Promise<unknown>[] = [];
  const body = new TextEncoder().encode(JSON.stringify({ model: modelId, stream: true }));
  const oauthFetcher: Fetcher = options.oauthFetcher ?? (async () => {
    throw new Error('Unexpected OAuth fetch');
  });

  const runWithController = async (runController: AbortController) => {
    const host = createHostScope({
      signal: runController.signal,
      waitUntil: work => {
        background.push(work);
        void work.catch(() => {});
      },
    });
    const call = host.run(asEntry(pipeline), {
      'http.headers': [['content-type', 'application/json']],
      'http.body': body,
      upstream: toUpstreamSnapshot(current),
      model,
    }, { services: { fetcher: async () => oauthFetcher } });
    const answer = await call;
    host.discard(call);
    host.close();
    return answer;
  };

  return {
    controller,
    background,
    body,
    account: () => readClaudeCodeUpstreamState(current.state).accounts[0],
    run: () => runWithController(controller),
    runConcurrent: (runController = new AbortController()) => runWithController(runController),
  };
};

afterEach(() => vi.restoreAllMocks());

test('authorize-and-retry wraps access token in Secret<string>, verifies redaction and revealSecret, and preserves response canary', async () => {
  let capturedAuth: string | Secret<string> | undefined;
  let capturedBody: Uint8Array | null = null;
  const harness = createHarness({
    onAttempt: async facts => {
      capturedAuth = getHeader(facts['http.headers'], 'authorization');
      capturedBody = facts['http.body'];
      return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
    },
  });

  const answer = await harness.run();
  expect(answer).toEqual({ http: { status: 200, statusText: 'OK', headers: [], body: null } });
  expect(capturedAuth).toBeDefined();
  expect(typeof capturedAuth).toBe('object');
  expect(String(capturedAuth)).toBe('[secret]');
  expect(JSON.stringify(capturedAuth)).toBe('"[secret]"');
  expect(revealSecret(capturedAuth as Secret<string>)).toBe('Bearer at_secret_cached');
  expect(capturedBody).toBe(harness.body);
});

test('401 retry calls scope.abort(call).discard() before refreshing, replays identical serialized body bytes, and preserves winning canary', async () => {
  const events: string[] = [];
  let firstAttemptSignal: AbortSignal | undefined;
  let firstBodyDrained = false;
  const observedBodies: (Uint8Array | null)[] = [];
  const observedAuth: string[] = [];
  let attempts = 0;

  const harness = createHarness({
    oauthFetcher: async url => {
      events.push('refresh');
      expect(url).toBe('https://platform.claude.com/v1/oauth/token');
      expect(firstAttemptSignal?.aborted).toBe(true);
      return Response.json({
        access_token: 'at_secret_refreshed',
        refresh_token: 'rt_secret_v2',
        expires_in: 3600,
        scope: 'user:inference',
      });
    },
    onAttempt: async (facts, scope) => {
      attempts += 1;
      observedBodies.push(facts['http.body']);
      const header = getHeader(facts['http.headers'], 'authorization');
      observedAuth.push(typeof header === 'string' ? header : revealSecret(header!));
      if (attempts === 1) {
        firstAttemptSignal = scope.signal;
        scope.signal.addEventListener('abort', () => events.push('abort-first'), { once: true });
        const body = scope.createStream(async function* () {
          try {
            yield { ok: true, value: new TextEncoder().encode('stale') };
          } finally {
            firstBodyDrained = true;
          }
        });
        return { http: { status: 401, statusText: 'Unauthorized', headers: [], body } };
      }
      events.push('retry');
      expect(scope.signal.aborted).toBe(false);
      return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
    },
  });

  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  const answer = await harness.run();
  await Promise.all(harness.background);

  expect(answer).toEqual({ http: { status: 200, statusText: 'OK', headers: [], body: null } });
  expect(events).toEqual(['abort-first', 'refresh', 'retry']);
  expect(firstBodyDrained).toBe(true);
  expect(observedAuth).toEqual(['Bearer at_secret_cached', 'Bearer at_secret_refreshed']);
  expect(observedBodies[0]).toBe(harness.body);
  expect(observedBodies[1]).toBe(harness.body);
  expect(harness.account().refreshToken).toBe('rt_secret_v2');
  // Data-plane rotation logs through scope.log, never console.info from src/log.ts.
  expect(infoSpy).not.toHaveBeenCalled();
});

test.each([
  ['transport', async () => { throw new HttpTransportError(new Error('dial timeout')); }, 'api_error', 'dial timeout'],
  ['http 503', async () => Response.json({ error: 'service_unavailable', error_description: 'Try later' }, { status: 503 }), 'api_error', 'Try later'],
  ['http 429', async () => Response.json({ error: 'too_many_requests', error_description: 'Slow down' }, { status: 429 }), 'rate_limit_error', 'Slow down'],
  ['non-JSON', async () => new Response('<html>Bad Gateway</html>', { status: 502 }), 'api_error', 'non-JSON body'],
] as const)('converts transient %s OAuth refresh failure into Anthropic ProtocolError without panicking', async (_label, oauthFetcher, expectedType, expectedMessage) => {
  let upstreamCalled = false;
  const harness = createHarness({
    account: makeAccount({ accessToken: null }),
    oauthFetcher,
    onAttempt: async () => {
      upstreamCalled = true;
      return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
    },
  });

  const answer = await harness.run();
  expect(upstreamCalled).toBe(false);
  expect(answer).toMatchObject({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        type: 'error',
        error: {
          type: expectedType,
          message: expect.stringContaining(expectedMessage),
        },
      },
    },
  });
});

test('re-checks scope.signal.aborted after token refresh before issuing 401 retry and returns local 499 error', async () => {
  let attempts = 0;
  const controller = new AbortController();
  const harness = createHarness({
    oauthFetcher: async () => {
      // Simulate client abort landing right as the OAuth refresh completes.
      const response = Response.json({
        access_token: 'at_secret_refreshed',
        refresh_token: 'rt_secret_v2',
        expires_in: 3600,
        scope: 'user:inference',
      });
      queueMicrotask(() => controller.abort(new Error('client disconnected after refresh')));
      return response;
    },
    onAttempt: async () => {
      attempts += 1;
      return { http: { status: 401, statusText: 'Unauthorized', headers: [], body: null } };
    },
  });
  controller.signal.addEventListener('abort', () => harness.controller.abort(controller.signal.reason), { once: true });

  const answer = await harness.run();
  await Promise.all(harness.background);

  expect(attempts).toBe(1);
  expect(answer).toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Upstream request cancelled' },
      },
    },
  });
});

test('aborts in-flight OAuth token refresh via scope.signal and returns local 499 error', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const refreshStarted = Promise.withResolvers<AbortSignal>();
  const harness = createHarness({
    account: makeAccount({ accessToken: null }),
    oauthFetcher: async (_url, init) => {
      refreshStarted.resolve(init.signal!);
      return await new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    },
    onAttempt: async () => {
      throw new Error('Upstream attempt must not start after aborted refresh');
    },
  });

  const pending = harness.run();
  const refreshSignal = await refreshStarted.promise;
  harness.controller.abort(new Error('cancelled during refresh'));
  expect(refreshSignal.aborted).toBe(true);

  const answer = await pending;
  await Promise.all(harness.background);
  expect(warn).not.toHaveBeenCalled();
  expect(answer).toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Upstream request cancelled' },
      },
    },
  });
});

test('local 503 unavailable and 429 rate-limited errors carry top-level Anthropic type:error envelope', async () => {
  const unavailableHarness = createHarness({
    account: makeAccount({ state: 'refresh_failed', stateMessage: 'Revoked', accessToken: null }),
    onAttempt: async () => { throw new Error('must not dial'); },
  });
  expect(await unavailableHarness.run()).toEqual({
    http: { status: 503, statusText: '', headers: [['content-type', 'application/json']], body: null },
    outcome: {
      kind: 'error',
      source: 'local',
      error: {
        type: 'error',
        error: { type: 'claude_code_upstream_unavailable', message: 'Claude Code account is refresh_failed: Revoked' },
      },
    },
  });

  const resetUnix = Math.floor(Date.now() / 1000) + 120;
  const resetIso = new Date(resetUnix * 1000).toISOString();
  const rateLimitedHarness = createHarness({
    account: makeAccount({
      quotaSnapshot: {
        fetchedAt: Date.now(),
        modelId,
        data: parseClaudeCodeQuotaHeaders(new Headers({
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-reset': String(resetUnix),
        })),
      },
    }),
    onAttempt: async () => { throw new Error('must not dial'); },
  });
  expect(await rateLimitedHarness.run()).toMatchObject({
    http: {
      status: 429,
      headers: expect.arrayContaining([
        ['content-type', 'application/json'],
        ['retry-after', expect.stringMatching(/^[1-9]\d*$/)],
      ]),
      body: null,
    },
    outcome: {
      kind: 'error',
      source: 'local',
      error: {
        type: 'error',
        error: {
          type: 'claude_code_rate_limited',
          message: `Claude Code upstream rate-limited until ${resetIso}`,
          retry_at: resetIso,
        },
      },
    },
  });
});

test('sole-waiter abort during post-rotation saveState detaches persistence to waitUntil and serves concurrent caller without re-refreshing', async () => {
  const saveStarted = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  let oauthCalls = 0;
  const observedAuth: string[] = [];

  const harness = createHarness({
    account: makeAccount({ accessToken: null, refreshToken: 'rt_v1_stale' }),
    beforeSaveState: async () => {
      saveStarted.resolve();
      await releaseSave.promise;
    },
    oauthFetcher: async () => {
      oauthCalls += 1;
      return Response.json({
        access_token: 'at_secret_committed',
        refresh_token: 'rt_v2_committed',
        expires_in: 3600,
        scope: 'user:inference',
      });
    },
    onAttempt: async facts => {
      const header = getHeader(facts['http.headers'], 'authorization');
      observedAuth.push(typeof header === 'string' ? header : revealSecret(header!));
      return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
    },
  });

  const firstRun = harness.run();
  await saveStarted.promise;
  harness.controller.abort(new Error('first caller aborted during saveState'));

  const firstAnswer = await firstRun;
  expect(firstAnswer).toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: { type: 'error', error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } },
    },
  });
  expect(harness.background).toHaveLength(1);

  const secondRun = harness.runConcurrent();
  releaseSave.resolve();

  const [secondAnswer] = await Promise.all([secondRun, ...harness.background]);
  expect(secondAnswer).toEqual({ http: { status: 200, statusText: 'OK', headers: [], body: null } });
  expect(oauthCalls).toBe(1);
  expect(observedAuth).toEqual(['Bearer at_secret_committed']);
  expect(harness.account().refreshToken).toBe('rt_v2_committed');
});

test('sole-waiter abort during failing post-rotation saveState logs through worker.log without credentials and rejects waitUntil with original error', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const saveStarted = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const dbError = new Error('D1 commit failed');

  const harness = createHarness({
    account: makeAccount({ accessToken: null, refreshToken: 'rt_secret_original' }),
    beforeSaveState: async () => {
      saveStarted.resolve();
      await releaseSave.promise;
    },
    oauthFetcher: async () => Response.json({
      access_token: 'at_secret_rotated',
      refresh_token: 'rt_secret_rotated',
      expires_in: 3600,
      scope: 'user:inference',
    }),
    onAttempt: async () => { throw new Error('must not dial after abort'); },
  });

  const firstRun = harness.run();
  await saveStarted.promise;
  harness.controller.abort(new Error('client aborted during saveState'));

  const firstAnswer = await firstRun;
  expect(firstAnswer.http).toBeNull();
  expect(harness.background).toHaveLength(1);

  releaseSave.reject(dbError);
  await expect(harness.background[0]).rejects.toBe(dbError);

  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.authorize-and-retry');
  expect(logged).toContain('claude_code_refresh_token_persist_failed');
  expect(logged).toContain(dbError.message);
  expect(logged).not.toContain('rt_secret_original');
  expect(logged).not.toContain('rt_secret_rotated');
  expect(logged).not.toContain('at_secret_rotated');
});

test('abort on the microtask cusp right after OAuth body close commits saveState via waitUntil without exiting-scope crash', async () => {
  const saveStarted = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  let saveStateEntered = false;
  let oauthCalls = 0;
  const observedAuth: string[] = [];

  const harness = createHarness({
    account: makeAccount({ accessToken: null, refreshToken: 'rt_cusp_v1' }),
    beforeSaveState: async () => {
      saveStateEntered = true;
      saveStarted.resolve();
      await releaseSave.promise;
    },
    oauthFetcher: async () => {
      oauthCalls += 1;
      let pulls = 0;
      const bodyBytes = new TextEncoder().encode(JSON.stringify({
        access_token: 'at_secret_cusp_committed',
        refresh_token: 'rt_secret_cusp_v2',
        expires_in: 3600,
        scope: 'user:inference',
      }));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(bodyBytes);
            return;
          }
          controller.close();
          // Abort synchronously right after closing the OAuth response stream,
          // while ensureClaudeCodeAccessTokenInner is still in the 'refreshing'
          // phase and has not yet entered saveState.
          expect(saveStateEntered).toBe(false);
          harness.controller.abort(new Error('client aborted on microtask cusp'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    },
    onAttempt: async facts => {
      const header = getHeader(facts['http.headers'], 'authorization');
      observedAuth.push(typeof header === 'string' ? header : revealSecret(header!));
      return { http: { status: 200, statusText: 'OK', headers: [], body: null } };
    },
  });

  const firstAnswer = await harness.run();
  expect(firstAnswer).toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: { type: 'error', error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } },
    },
  });
  expect(harness.background).toHaveLength(1);

  await saveStarted.promise;
  const secondRun = harness.runConcurrent();
  releaseSave.resolve();

  const [secondAnswer] = await Promise.all([secondRun, ...harness.background]);
  expect(secondAnswer).toEqual({ http: { status: 200, statusText: 'OK', headers: [], body: null } });
  expect(oauthCalls).toBe(1);
  expect(observedAuth).toEqual(['Bearer at_secret_cusp_committed']);
  expect(harness.account().refreshToken).toBe('rt_secret_cusp_v2');
});

test('abort on the microtask cusp right after OAuth body close propagates saveState failure via waitUntil without exiting-scope crash', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const saveStarted = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  let saveStateEntered = false;
  const dbError = new Error('D1 cusp commit failed');

  const harness = createHarness({
    account: makeAccount({ accessToken: null, refreshToken: 'rt_cusp_fail_v1' }),
    beforeSaveState: async () => {
      saveStateEntered = true;
      saveStarted.resolve();
      await releaseSave.promise;
    },
    oauthFetcher: async () => {
      let pulls = 0;
      const bodyBytes = new TextEncoder().encode(JSON.stringify({
        access_token: 'at_secret_cusp_fail',
        refresh_token: 'rt_secret_cusp_fail_v2',
        expires_in: 3600,
        scope: 'user:inference',
      }));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(bodyBytes);
            return;
          }
          controller.close();
          expect(saveStateEntered).toBe(false);
          harness.controller.abort(new Error('client aborted on microtask cusp'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    },
    onAttempt: async () => { throw new Error('must not dial after abort'); },
  });

  const firstAnswer = await harness.run();
  expect(firstAnswer.http).toBeNull();
  expect(harness.background).toHaveLength(1);

  await saveStarted.promise;
  releaseSave.reject(dbError);
  await expect(harness.background[0]).rejects.toBe(dbError);

  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.authorize-and-retry');
  expect(logged).toContain('claude_code_refresh_token_persist_failed');
  expect(logged).toContain(dbError.message);
  expect(logged).not.toContain('rt_cusp_fail_v1');
  expect(logged).not.toContain('rt_secret_cusp_fail_v2');
  expect(logged).not.toContain('at_secret_cusp_fail');
});
