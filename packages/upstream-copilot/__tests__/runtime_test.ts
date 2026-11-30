import { afterEach, describe, expect, test, vi } from 'vitest';

import { createCopilotRuntime } from '../src/runtime.ts';
import { emptyCopilotUpstreamState, readCopilotUpstreamState } from '../src/state.ts';
import { HttpTransportError, isCausedBy, type Fetcher } from '@floway-dev/http';
import { revealSecret } from '@floway-dev/pipeline/transport';
import type { UpstreamRecord, UpstreamRuntimeRepo } from '@floway-dev/upstream';

const UPSTREAM_ID = 'up_copilot_runtime_test';
const TOKEN_BASE_URL = 'https://api.individual.githubcopilot.com';

const baseRecord: UpstreamRecord = {
  id: UPSTREAM_ID,
  kind: 'copilot',
  name: 'runtime-test',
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
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_runtime_test',
    user: { id: 1, login: 't', name: null, avatar_url: '' },
  },
};

const createRuntimeRepo = (): UpstreamRuntimeRepo => {
  let state: unknown = emptyCopilotUpstreamState();
  return {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...baseRecord, state, version: 1 }),
      saveState: async (_id, mutate) => {
        state = readCopilotUpstreamState(mutate(state, 1));
      },
    },
  };
};

const tokenJsonResponse = (token = 'tok-refreshed'): Response => Response.json({
  token,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  refresh_in: 1800,
  endpoints: { api: TOKEN_BASE_URL },
});

const auth = { id: UPSTREAM_ID, githubHost: 'github.com', githubToken: 'ghu_runtime_test' };

describe('Copilot runtime credentials retry and abort handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('retries transient transport failures with exponential backoff and succeeds', async () => {
    vi.useFakeTimers();
    const runtime = createCopilotRuntime({ repo: createRuntimeRepo() });
    const warn = vi.fn();
    let attempts = 0;
    const fetcher: Fetcher = async () => {
      attempts += 1;
      if (attempts < 3) throw new HttpTransportError(`transient ${attempts}`);
      return tokenJsonResponse('tok-after-retry');
    };

    const pending = runtime.credentials(auth, fetcher, new AbortController().signal, warn);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(2);

    await vi.advanceTimersByTimeAsync(2000);
    const resolved = await pending;
    expect(attempts).toBe(3);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error('expected credentials');
    expect(resolved.value.baseUrl).toBe(TOKEN_BASE_URL);
    expect(revealSecret(resolved.value.token)).toBe('tok-after-retry');
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['Error reason', new Error('caller cancelled')],
    ['string reason', 'client disconnected'],
    ['plain object reason', { code: 'USER_CANCEL', detail: 499 }],
  ])('resolves abort cleanly during retry backoff with a %s instead of panicking', async (_label, reason) => {
    vi.useFakeTimers();
    const runtime = createCopilotRuntime({ repo: createRuntimeRepo() });
    const controller = new AbortController();
    let attempts = 0;
    const fetcher: Fetcher = async () => {
      attempts += 1;
      throw new HttpTransportError('transient failure');
    };

    const pending = runtime.credentials(auth, fetcher, controller.signal, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    controller.abort(reason);
    const resolved = await pending;
    expect(attempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(resolved).toMatchObject({
      ok: false,
      error: { kind: 'io', error: { kind: 'abort', cause: reason } },
    });
    if (!resolved.ok && resolved.error.kind === 'io') {
      expect(resolved.error.error.cause).toBe(reason);
    }
  });

  test.each([
    ['string reason', 'stream closed mid-flight'],
    ['plain object reason', { reason: 'timeout' }],
  ])('resolves abort cleanly during an in-flight token request with a %s', async (_label, reason) => {
    const runtime = createCopilotRuntime({ repo: createRuntimeRepo() });
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const fetcher: Fetcher = async (_url, init) => {
      started.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        }, { once: true });
      });
    };

    const pending = runtime.credentials(auth, fetcher, controller.signal, () => {});
    await started.promise;
    controller.abort(reason);

    const resolved = await pending;
    expect(resolved).toMatchObject({
      ok: false,
      error: { kind: 'io', error: { kind: 'abort', cause: reason } },
    });
    if (!resolved.ok && resolved.error.kind === 'io') {
      expect(resolved.error.error.cause).toBe(reason);
    }
  });

  test('does not retry terminal HTTP 403 or 429 token exchange responses', async () => {
    for (const status of [403, 429]) {
      const runtime = createCopilotRuntime({ repo: createRuntimeRepo() });
      let attempts = 0;
      const fetcher: Fetcher = async () => {
        attempts += 1;
        return new Response(`status ${status}`, { status });
      };
      const resolved = await runtime.credentials(auth, fetcher, new AbortController().signal, () => {});
      expect(attempts).toBe(1);
      expect(resolved.ok).toBe(false);
      if (!resolved.ok && resolved.error.kind === 'http') {
        expect(resolved.error.response.status).toBe(status);
        await resolved.error.response.body?.return();
      }
    }
  });

  test('propagates caller abort to a live 403 response body after credentials returns', async () => {
    const runtime = createCopilotRuntime({ repo: createRuntimeRepo() });
    const controller = new AbortController();
    const pulled = Promise.withResolvers<void>();
    let fetchSignal: AbortSignal | null | undefined;
    const fetcher: Fetcher = async (_url, init) => {
      fetchSignal = init.signal;
      const body = new ReadableStream<Uint8Array>({
        pull(streamController) {
          pulled.resolve();
          init.signal?.addEventListener('abort', () => {
            streamController.error(init.signal?.reason);
          }, { once: true });
        },
      });
      return new Response(body, { status: 403 });
    };

    const resolved = await runtime.credentials(auth, fetcher, controller.signal, () => {});
    expect(resolved.ok).toBe(false);
    if (resolved.ok || resolved.error.kind !== 'http') throw new Error('expected HTTP failure');
    expect(resolved.error.response.status).toBe(403);
    const { body } = resolved.error.response;
    if (body === null) throw new Error('expected live error body');

    const reading = body.next();
    await pulled.promise;
    const reason = 'caller aborted while reading 403 body';
    controller.abort(reason);

    expect(fetchSignal?.aborted).toBe(true);
    const item = await reading;
    expect(item.done).toBe(false);
    if (item.done || item.value.ok) throw new Error('expected abort stream error');
    expect(item.value.error.kind).toBe('abort');
    expect(isCausedBy(item.value.error.cause, reason)).toBe(true);
    expect((await body.next()).done).toBe(true);
  });
});
