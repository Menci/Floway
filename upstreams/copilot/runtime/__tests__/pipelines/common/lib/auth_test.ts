import { expect, test, vi } from 'vitest';

import {
  invalidateCopilotToken,
  type CopilotAuth,
} from '../../../../src/auth.ts';
import { clearInProcessCopilotTokenCache } from '../../../../src/index.ts';
import { resolveCopilotToken } from '../../../../src/pipelines/common/lib/auth.ts';
import type { CopilotUpstreamState } from '../../../../src/state.ts';
import { HttpTransportError } from '@floway-dev/http';
import { getHeader } from '@floway-dev/pipeline';
import { jsonResponse } from '@floway-dev/test-utils';
import type { OAuthDetach, UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

const UPSTREAM_ID = 'up_copilot_test';
const TOKEN_BASE_URL = 'https://api.individual.githubcopilot.com';

const defaultAuth = (overrides: Partial<CopilotAuth> = {}): CopilotAuth => ({
  id: UPSTREAM_ID,
  version: 1,
  githubHost: 'github.com',
  githubToken: 'ghu_test',
  ...overrides,
});

const tokenResponse = (token = 'tok-test', baseUrl = TOKEN_BASE_URL): Response => jsonResponse({
  token,
  expires_at: 4_102_444_800,
  refresh_in: 1800,
  endpoints: { api: baseUrl },
});

const createRepoAndClearCache = (initialState: unknown = null): {
  readonly repo: UpstreamRuntimeRepo;
  readonly getState: () => unknown;
  readonly setState: (next: unknown) => void;
} => {
  let state: unknown = initialState;
  const version = 1;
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
    optionOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  clearInProcessCopilotTokenCache();
  const repo = stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...stub, state, version }),
      saveState: async (_id, mutate) => {
        state = mutate(state, version);
      },
    },
  });
  return {
    repo,
    getState: () => state,
    setState: next => { state = next; },
  };
};

test('resolveCopilotToken maps 429 + Retry-After, transport errors, and caller aborts to OperationError values', async () => {
  const { repo } = createRepoAndClearCache();
  let attempts = 0;
  const httpResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      attempts++;
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '42', 'content-type': 'text/plain' },
      });
    },
    repo,
    new AbortController().signal,
  );

  expect(attempts).toBe(1);
  expect(httpResult.ok).toBe(false);
  if (httpResult.ok) throw new Error('expected 429 OperationError');
  const httpError = httpResult.error;
  if (httpError.kind !== 'raw') throw new Error('expected raw 429 OperationError');
  expect(httpError.head.status).toBe(429);
  expect(getHeader(httpError.head.headers, 'retry-after')).toBe('42');
  expect(httpError.body).toEqual({ kind: 'text', text: 'rate limited' });

  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const transportErr = new HttpTransportError(new Error('socket reset'));
  const transportPromise = resolveCopilotToken(
    defaultAuth(),
    async () => { throw transportErr; },
    repo,
    new AbortController().signal,
  );
  await vi.runAllTimersAsync();
  const transportResult = await transportPromise;
  vi.useRealTimers();
  vi.restoreAllMocks();

  expect(transportResult.ok).toBe(false);
  if (transportResult.ok) throw new Error('expected transport OperationError');
  expect(transportResult).toEqual({
    ok: false,
    error: { kind: 'transport', error: transportErr },
  });

  // Pre-aborted caller returns value-based aborted outcome without throwing or dialing.
  const preAbortController = new AbortController();
  const preAbortReason = new DOMException('caller cancelled', 'AbortError');
  preAbortController.abort(preAbortReason);
  let dialedOnPreAbort = false;
  const preAbortedResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      dialedOnPreAbort = true;
      return tokenResponse();
    },
    repo,
    preAbortController.signal,
  );
  expect(dialedOnPreAbort).toBe(false);
  expect(preAbortedResult.ok).toBe(false);
  if (preAbortedResult.ok) throw new Error('expected aborted OperationError');
  expect(preAbortedResult).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: preAbortReason },
  });

  // Mid-flight caller abort returns value-based aborted outcome and never throws.
  const midAbortController = new AbortController();
  const midAbortReason = new DOMException('aborted mid-dial', 'AbortError');
  const midAbortedResult = await resolveCopilotToken(
    defaultAuth(),
    async () => {
      midAbortController.abort(midAbortReason);
      throw midAbortReason;
    },
    repo,
    midAbortController.signal,
  );
  expect(midAbortedResult.ok).toBe(false);
  if (midAbortedResult.ok) throw new Error('expected mid-dial aborted OperationError');
  expect(midAbortedResult).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: midAbortReason },
  });
});

test('resolveCopilotToken deduplicates concurrent cold and expired fetches into a single-flight call', async () => {
  const { repo } = createRepoAndClearCache({
    knownModels: null,
    copilotToken: { token: 'tok-expired', expiresAt: 1, baseUrl: TOKEN_BASE_URL },
    quotaSnapshot: null,
    seat: null,
  } satisfies CopilotUpstreamState);

  let releaseFetch!: () => void;
  let fetchCalls = 0;
  const fetcher = async (): Promise<Response> => {
    fetchCalls += 1;
    await new Promise<void>(resolve => {
      releaseFetch = resolve;
    });
    return tokenResponse(`tok-sf-${fetchCalls}`);
  };

  const detached: Promise<void>[] = [];
  const detach: OAuthDetach = worker => {
    detached.push(Promise.resolve().then(() => worker()));
  };

  const firstPromise = resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal, { detach });
  const secondPromise = resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal, { detach });
  const thirdPromise = resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal, { detach });

  // Let the single flight start its network call before releasing it.
  await vi.waitFor(() => {
    expect(fetchCalls).toBe(1);
  });
  releaseFetch();

  const [first, second, third] = await Promise.all([firstPromise, secondPromise, thirdPromise]);
  await Promise.all(detached);

  expect(fetchCalls).toBe(1);
  for (const resolved of [first, second, third]) {
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected single-flight token');
    expect(resolved.value.token.token).toBe('tok-sf-1');
    expect(resolved.value.freshlyMinted).toBe(true);
  }

  // Subsequent call hits L1 cache and marks freshlyMinted=false.
  const cached = await resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal, { detach });
  expect(fetchCalls).toBe(1);
  expect(cached.ok).toBe(true);
  if (cached.ok) {
    expect(cached.value.token.token).toBe('tok-sf-1');
    expect(cached.value.freshlyMinted).toBe(false);
  }
});

test('invalidateCopilotToken compare-and-clears L1 and DB without wiping a newer token', async () => {
  const { repo, getState } = createRepoAndClearCache();
  let fetchCalls = 0;
  const fetcher = async (): Promise<Response> => {
    fetchCalls += 1;
    return tokenResponse(`tok-${fetchCalls}`);
  };

  const first = await resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal);
  if (!first.ok) throw new Error('expected first token');
  expect(first.value.token.token).toBe('tok-1');

  // Matching token clears both L1 and persisted state.
  await invalidateCopilotToken(UPSTREAM_ID, 'tok-1', repo);
  expect((getState() as CopilotUpstreamState).copilotToken).toBeNull();

  const second = await resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal);
  if (!second.ok) throw new Error('expected second token');
  expect(second.value.token.token).toBe('tok-2');
  expect(fetchCalls).toBe(2);

  // Delayed invalidation for tok-1 leaves tok-2 intact in both L1 and DB.
  await invalidateCopilotToken(UPSTREAM_ID, 'tok-1', repo);
  expect((getState() as CopilotUpstreamState).copilotToken?.token).toBe('tok-2');

  const third = await resolveCopilotToken(defaultAuth(), fetcher, repo, new AbortController().signal);
  if (!third.ok) throw new Error('expected cached tok-2');
  expect(third.value.token.token).toBe('tok-2');
  expect(third.value.freshlyMinted).toBe(false);
  expect(fetchCalls).toBe(2);
});
