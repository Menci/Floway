import { expect, test, vi } from 'vitest';

import type { CopilotAuth } from '../../../../src/auth.ts';
import { clearInProcessCopilotTokenCache } from '../../../../src/index.ts';
import { resolveCopilotToken } from '../../../../src/pipelines/common/lib/auth.ts';
import { HttpTransportError } from '@floway-dev/http';
import { getHeader } from '@floway-dev/pipeline';
import { jsonResponse, stubUpstreamRuntimeRepo } from '@floway-dev/test-utils';
import type { UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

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

const createRepoAndClearCache = (): UpstreamRuntimeRepo => {
  let state: unknown = null;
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
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: { githubHost: 'github.com', githubToken: 'ghu_test', user: { id: 1, login: 't', name: null, avatar_url: '' } },
  };
  clearInProcessCopilotTokenCache();
  return stubUpstreamRuntimeRepo({
    upstreams: {
      getById: async () => ({ ...stub, state, version }),
      saveState: async (_id, mutate) => {
        state = mutate(state, version);
      },
    },
  });
};

test('resolveCopilotToken maps 429 + Retry-After, transport errors, and caller aborts to OperationErrorResponse values', async () => {
  const repo = createRepoAndClearCache();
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
  if (httpResult.ok) throw new Error('expected 429 OperationErrorResponse');
  expect(typeof httpResult.error['outbound.http.dialStartedAt']).toBe('number');
  const httpHead = httpResult.error['outbound.http.head'];
  if (!httpHead.ok) throw new Error('expected ok outbound.http.head');
  expect(httpHead.value.status).toBe(429);
  expect(getHeader(httpHead.value.headers, 'retry-after')).toBe('42');
  expect(httpResult.error.response).toEqual({
    ok: false,
    error: { kind: 'raw', body: { kind: 'text', text: 'rate limited' } },
  });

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
  if (transportResult.ok) throw new Error('expected transport OperationErrorResponse');
  expect(typeof transportResult.error['outbound.http.dialStartedAt']).toBe('number');
  expect(transportResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'transport', error: transportErr },
  });
  expect(transportResult.error.response).toEqual({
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
  if (preAbortedResult.ok) throw new Error('expected aborted OperationErrorResponse');
  expect(preAbortedResult.error['outbound.http.dialStartedAt']).toBeUndefined();
  expect(preAbortedResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: preAbortReason },
  });
  expect(preAbortedResult.error.response).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: preAbortReason },
  });

  // Mid-flight caller abort returns value-based aborted outcome with dialStartedAt and never throws.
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
  if (midAbortedResult.ok) throw new Error('expected mid-dial aborted OperationErrorResponse');
  expect(typeof midAbortedResult.error['outbound.http.dialStartedAt']).toBe('number');
  expect(midAbortedResult.error['outbound.http.head']).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: midAbortReason },
  });
  expect(midAbortedResult.error.response).toEqual({
    ok: false,
    error: { kind: 'aborted', reason: midAbortReason },
  });
});
