import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  acquireCopilotToken,
  attachCopilotAuthHeaders,
  clearInProcessCopilotTokenCache,
  copilotBaseHeaders,
  exchangeCopilotToken,
  getCopilotToken,
  isCopilotTokenParseError,
} from '../src/auth.ts';
import type { CopilotUpstreamState } from '../src/state.ts';
import { copilotUpstreamPlugin } from '../src/upstream.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry, type Entry } from '@floway-dev/pipeline';
import {
  assertEquals,
  createTestHostScope,
  jsonResponse,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamFetcherOptions,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
} from '@floway-dev/upstream';

const entryForUpstreamPipeline = <Op extends UpstreamOperation>(
  op: Op,
  pipeline: UpstreamPipeline<Op>,
): Entry<UpstreamRequestEntry<Op>, UpstreamResponseExit<Op>, UpstreamServices> => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test:dispatch:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: {
      target: {
        request: {},
        response: { needs: upstreamExitSlots<Op>() },
      },
    },
    execute: async (facts, scope) => await scope.into.target(facts),
  });
  return asEntry(space.compose(`test:entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { target: pipeline },
  }));
};

const UPSTREAM_ID = 'up_copilot_test';
const TOKEN_BASE_URL = 'https://api.individual.githubcopilot.com';

const tokenResponse = (): Response => jsonResponse({
  token: 'tok-test',
  expires_at: 4_102_444_800,
  refresh_in: 1800,
  endpoints: { api: TOKEN_BASE_URL },
});

const createTestRepo = (initialState: unknown = null): {
  repo: UpstreamRuntimeRepo;
  getState: () => unknown;
  setState: (next: unknown) => void;
} => {
  let state = initialState;
  const stub: UpstreamRecord = {
    id: UPSTREAM_ID,
    kind: 'copilot',
    name: 'auth-test',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  clearInProcessCopilotTokenCache();
  return {
    repo: stubUpstreamRuntimeRepo({
      upstreams: {
        getById: async () => ({ ...stub, state, version: 1 }),
        saveState: async (_id, mutate) => {
          state = mutate(state, 1);
        },
      },
    }),
    getState: () => state,
    setState: next => { state = next; },
  };
};

const runGetToken = async (fetcher: Fetcher, signal?: AbortSignal) => {
  const { repo } = createTestRepo();
  return await getCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
    async () => fetcher,
    repo,
    signal === undefined ? undefined : { signal },
  );
};

describe('Copilot token exchange retries', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('makes four attempts after exact 1s, 2s, and 4s delays on transient failures and 5xx', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      if (tokenAttempts === 1) return new Response('gateway error', { status: 502 });
      if (tokenAttempts === 2) return new Response('unavailable', { status: 503 });
      if (tokenAttempts === 3) throw new Error('transient network failure');
      return tokenResponse();
    };

    const result = runGetToken(fetcher);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(tokenAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenAttempts).toBe(2);

    await vi.advanceTimersByTimeAsync(1999);
    expect(tokenAttempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenAttempts).toBe(3);

    await vi.advanceTimersByTimeAsync(3999);
    expect(tokenAttempts).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ token: 'tok-test', baseUrl: TOKEN_BASE_URL });
    expect(tokenAttempts).toBe(4);
  });

  test('retries a non-Error rejection and finally preserves the original value', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reason = 'proxy rejected';
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw reason;
    };

    const rejection = expect(runGetToken(fetcher)).rejects.toBe(reason);
    await vi.runAllTimersAsync();
    await rejection;
    expect(tokenAttempts).toBe(4);
  });

  test.each([401, 403, 429])('treats terminal %i HTTP status as non-retryable on the first attempt', async status => {
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      return new Response(`status ${status}`, { status });
    };

    await expect(runGetToken(fetcher)).rejects.toMatchObject({
      name: 'CopilotTokenFetchError',
      status,
      body: `status ${status}`,
    });
    expect(tokenAttempts).toBe(1);
  });

  test('stops immediately without retrying when signal aborts during fetch', async () => {
    const controller = new AbortController();
    const thrown = { customReason: 'aborted' };
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      controller.abort(thrown);
      throw thrown;
    };

    await expect(runGetToken(fetcher, controller.signal)).rejects.toBe(thrown);
    expect(tokenAttempts).toBe(1);
  });

  test('cancels backoff sleep cleanly and removes timers when aborted during backoff', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    const reason = new Error('cancelled during backoff');
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      throw new Error('transient');
    };

    const result = runGetToken(fetcher, controller.signal);
    const rejection = expect(result).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort(reason);
    await rejection;
    expect(tokenAttempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('retries a transient resp.text() body-read failure on a 200 response and succeeds on a later attempt', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let tokenAttempts = 0;
    const fetcher: Fetcher = async () => {
      tokenAttempts++;
      if (tokenAttempts === 1) {
        const broken = new Response('', { status: 200, headers: { 'content-type': 'application/json' } });
        vi.spyOn(broken, 'text').mockRejectedValueOnce(new Error('connection reset mid-body'));
        return broken;
      }
      return tokenResponse();
    };

    const result = runGetToken(fetcher);
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenAttempts).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ token: 'tok-test', baseUrl: TOKEN_BASE_URL });
    expect(tokenAttempts).toBe(2);
  });
});

test('malformed JSON token response does not panic and surfaces as a local ProtocolError', async () => {
  const { repo } = createTestRepo();
  let attempts = 0;
  const fetcher: Fetcher = async () => {
    attempts++;
    return new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };

  await expect(exchangeCopilotToken('github.com', 'ghu_test', fetcher)).rejects.toSatisfy(isCopilotTokenParseError);

  const acquired = await acquireCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
    async () => fetcher,
    repo,
  );
  expect(acquired.ok).toBe(false);
  if (acquired.ok) throw new Error('expected error result');
  expect(acquired.error.source).toBe('local');
  expect(acquired.error.status).toBe(502);
  expect(attempts).toBe(2);
});

test('token exchange routes GHE hosts to tenant API origin and follows endpoints.api', async () => {
  const { repo } = createTestRepo();
  const observed: string[] = [];
  const fetcher: Fetcher = async url => {
    observed.push(url);
    return jsonResponse({
      token: 'tok-ghe',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_in: 1800,
      endpoints: { api: 'https://api.business.githubcopilot.com' },
    });
  };

  const entry = await getCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'octocorp.ghe.com', githubToken: 'ghu_ghe' },
    async () => fetcher,
    repo,
  );

  assertEquals(observed, ['https://api.octocorp.ghe.com/copilot_internal/v2/token']);
  assertEquals(entry.baseUrl, 'https://api.business.githubcopilot.com');
});

test('getCopilotToken reads a still-valid Copilot token from state_json instead of refreshing', async () => {
  const { repo } = createTestRepo();
  let tokenFetches = 0;
  const fetcher: Fetcher = async () => {
    tokenFetches++;
    return jsonResponse({
      token: 'tok-persisted',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_in: 1800,
      endpoints: { api: TOKEN_BASE_URL },
    });
  };

  const auth = { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' };
  const first = await getCopilotToken(auth, async () => fetcher, repo);
  clearInProcessCopilotTokenCache();
  const second = await getCopilotToken(auth, async () => fetcher, repo);

  assertEquals(tokenFetches, 1);
  assertEquals(first.token, 'tok-persisted');
  assertEquals(second.token, 'tok-persisted');
});

test('getCopilotToken persists a minted token even when the row changed during the exchange', async () => {
  const harness = createTestRepo({ knownModels: null, copilotToken: null, quotaSnapshot: null });
  let exchanged = false;
  const fetcher: Fetcher = async () => {
    exchanged = true;
    harness.setState({
      knownModels: null,
      copilotToken: null,
      quotaSnapshot: { fetchedAt: 1, data: { observed_at: '2026-08-01T00:00:00.000Z', reset_at: null, quotas: {} } },
    });
    return jsonResponse({
      token: 'tok-test',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_in: 1800,
      endpoints: { api: TOKEN_BASE_URL },
    });
  };

  await getCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_test' },
    async () => fetcher,
    harness.repo,
  );

  assertEquals(exchanged, true);
  const persisted = harness.getState() as CopilotUpstreamState;
  assertEquals(persisted.copilotToken?.token, 'tok-test');
  assertEquals(persisted.quotaSnapshot?.fetchedAt, 1);
});

test('attachCopilotAuthHeaders marks Authorization as a Secret header', () => {
  const headers = attachCopilotAuthHeaders(copilotBaseHeaders(), 'tok-secret', 'application/json');
  expect(() => getHeader(headers, 'authorization')).toThrow(/Secret/);
  expect(getHeader(headers, 'content-type')).toBe('application/json');
  expect(getHeader(headers, 'x-request-id')).toBe(getHeader(headers, 'x-agent-task-id'));
});

test('data-plane token exchange requests purpose auxiliary fetcher and keeps Authorization secret until transport', async () => {
  const { repo } = createTestRepo();
  const fetcherPurposes: Array<UpstreamFetcherOptions['purpose']> = [];
  let wireAuthHeader: string | null = null;

  const entry = entryForUpstreamPipeline('openaiEmbeddings', copilotUpstreamPlugin.pipelines.openaiEmbeddings!);
  const testHost = createTestHostScope();
  const call = testHost.host.run(
    entry,
    {
      'http.headers': [['authorization', 'Bearer client-should-be-stripped']],
      upstream: stubUpstreamSnapshot({
        id: UPSTREAM_ID,
        kind: 'copilot',
        config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
      }),
      model: stubUpstreamModel({
        id: 'text-embedding-3-small',
        upstreamModelId: 'text-embedding-3-small',
        kind: 'embedding',
        endpoints: { openaiEmbeddings: {} },
        upstreamData: { rawModels: [{ id: 'text-embedding-3-small', supported_endpoints: ['/embeddings'] }] },
      }),
      payload: { model: 'text-embedding-3-small', input: 'hello' },
    },
    {
      services: {
        repo,
        fetcher: async (_upstream, options) => {
          fetcherPurposes.push(options?.purpose);
          return async (url, init) => {
            const pathname = new URL(url).pathname;
            if (pathname === '/copilot_internal/v2/token') return tokenResponse();
            wireAuthHeader = new Headers(init?.headers).get('authorization');
            return jsonResponse({ object: 'list', data: [], model: 'text-embedding-3-small' });
          };
        },
      },
    },
  );

  const result = await call;
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  expect(result.outcome.kind).toBe('result');
  expect(fetcherPurposes).toEqual(['auxiliary', undefined]);
  expect(wireAuthHeader).toBe('Bearer tok-test');
});

test('acquireCopilotToken preserves JSON array error bodies and uses standard JSON.parse on token endpoint errors', async () => {
  const { repo } = createTestRepo();
  const arrayBody = [{ loc: ['body', 'token'], msg: 'invalid' }];
  const arrayResult = await acquireCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_bad' },
    async () => async () => new Response(JSON.stringify(arrayBody), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }),
    repo,
  );
  expect(arrayResult.ok).toBe(false);
  if (arrayResult.ok) throw new Error('expected error result');
  expect(arrayResult.error.status).toBe(400);
  expect(arrayResult.error.body).toEqual(arrayBody);

  const objectResult = await acquireCopilotToken(
    { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_bad' },
    async () => async () => new Response('{"error":{"code":401.0,"message":"bad credentials"}}', {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }),
    repo,
  );
  expect(objectResult.ok).toBe(false);
  if (objectResult.ok) throw new Error('expected error result');
  expect(objectResult.error.status).toBe(401);
  expect(objectResult.error.body).toEqual({ error: { code: 401, message: 'bad credentials' } });
});
