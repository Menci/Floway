import { describe, expect, test, vi } from 'vitest';

import {
  createOAuthFlightRegistry,
  isOAuthTokenRateLimitError,
  OAuthRefreshTimeoutError,
  OAuthTokenRateLimitError,
  resolveOAuthAccessToken,
  type OAuthAccountState,
} from '../src/oauth.ts';
import { rawErrorResponse } from '../src/pipeline/error.ts';
import { isFailoverTransportError } from '@floway-dev/http';
import { getHeader } from '@floway-dev/pipeline';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('OAuth single-flight registry', () => {
  test('enforces bounded default timeout below workerd 30s waitUntil ceiling and honors per-call override', async () => {
    vi.useFakeTimers();
    try {
      const registry = createOAuthFlightRegistry();
      const defaultPending = registry.runSingleFlight({
        key: 'acct-default-timeout',
        execute: () => new Promise<string>(() => {}),
      });
      const defaultError = defaultPending.then(
        () => null,
        error => error,
      );

      await vi.advanceTimersByTimeAsync(15_000);
      const observedDefault = await defaultError;
      expect(observedDefault).toBeInstanceOf(OAuthRefreshTimeoutError);
      expect(isFailoverTransportError(observedDefault)).toBe(true);
      if (observedDefault instanceof OAuthRefreshTimeoutError) {
        expect(observedDefault.timeoutMs).toBe(15_000);
        expect(observedDefault.timeoutMs).toBeLessThan(30_000);
      }

      const explicitPending = registry.runSingleFlight({
        key: 'acct-explicit-timeout',
        timeoutMs: 500,
        execute: () => new Promise<string>(() => {}),
      });
      const explicitError = explicitPending.then(
        () => null,
        error => error,
      );

      await vi.advanceTimersByTimeAsync(500);
      const observedExplicit = await explicitError;
      expect(observedExplicit).toBeInstanceOf(OAuthRefreshTimeoutError);
      if (observedExplicit instanceof OAuthRefreshTimeoutError) {
        expect(observedExplicit.timeoutMs).toBe(500);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test('coalesces concurrent callers with detach onto one refresh; cancelling one waiter aborts only that waiter', async () => {
    const registry = createOAuthFlightRegistry();
    const detachedTasks: Promise<void>[] = [];
    const detach = (worker: () => void | Promise<void>): void => {
      detachedTasks.push(Promise.resolve().then(worker));
    };

    const gate = deferred<string>();
    let executeCount = 0;
    let flightSignalAborted = false;

    const firstController = new AbortController();
    const secondController = new AbortController();

    const firstCall = registry.runSingleFlight({
      key: 'acct-1',
      signal: firstController.signal,
      detach,
      execute: async flightSignal => {
        executeCount += 1;
        flightSignal.addEventListener('abort', () => {
          flightSignalAborted = true;
        });
        return await gate.promise;
      },
    });

    const secondCall = registry.runSingleFlight({
      key: 'acct-1',
      signal: secondController.signal,
      detach,
      execute: async () => {
        executeCount += 1;
        return 'should-not-run';
      },
    });

    expect(registry.inFlightSize()).toBe(1);
    expect(executeCount).toBe(1);

    // Abort the initiating caller: only that caller rejects, while the detached
    // shared rotation completes and delivers to the second caller.
    firstController.abort(new Error('first caller disconnected'));
    await expect(firstCall).rejects.toThrow('first caller disconnected');
    expect(flightSignalAborted).toBe(false);
    expect(registry.inFlightSize()).toBe(1);

    gate.resolve('fresh-access-token');
    expect(await secondCall).toBe('fresh-access-token');
    await Promise.all(detachedTasks);
    expect(registry.inFlightSize()).toBe(0);
    expect(detachedTasks).toHaveLength(1);
  });

  test('does not publish into inFlight registry when initiator omits detach', async () => {
    const registry = createOAuthFlightRegistry();
    const firstGate = deferred<string>();
    const secondGate = deferred<string>();
    let runs = 0;

    const first = registry.runSingleFlight({
      key: 'acct-no-detach',
      execute: async () => {
        runs += 1;
        return await firstGate.promise;
      },
    });

    // Registry stays empty because no detach hook was supplied.
    expect(registry.inFlightSize()).toBe(0);

    const second = registry.runSingleFlight({
      key: 'acct-no-detach',
      execute: async () => {
        runs += 1;
        return await secondGate.promise;
      },
    });

    expect(registry.inFlightSize()).toBe(0);
    expect(runs).toBe(2);

    firstGate.resolve('token-a');
    secondGate.resolve('token-b');
    expect(await first).toBe('token-a');
    expect(await second).toBe('token-b');
  });

  test('enforces bounded timeout on hung refresh and clears registry entry so subsequent callers succeed', async () => {
    const registry = createOAuthFlightRegistry({ timeoutMs: 25 });
    const detachedTasks: Promise<void>[] = [];
    const detach = (worker: () => void | Promise<void>): void => {
      detachedTasks.push(Promise.resolve().then(worker));
    };

    let observedFlightAbort = false;
    await expect(registry.runSingleFlight({
      key: 'acct-timeout',
      detach,
      execute: async flightSignal => {
        flightSignal.addEventListener('abort', () => {
          observedFlightAbort = true;
        });
        // Never settles even after abort.
        return await new Promise<string>(() => {});
      },
    })).rejects.toBeInstanceOf(OAuthRefreshTimeoutError);

    await Promise.all(detachedTasks);
    expect(observedFlightAbort).toBe(true);
    expect(registry.inFlightSize()).toBe(0);

    // Registry is clean and unpoisoned for subsequent refreshes.
    const next = await registry.runSingleFlight({
      key: 'acct-timeout',
      detach,
      execute: async () => 'recovered-token',
    });
    expect(next).toBe('recovered-token');
    expect(registry.inFlightSize()).toBe(0);
  });

  test('never invokes execute or leaks registry entry when detach throws synchronously', async () => {
    const registry = createOAuthFlightRegistry({ timeoutMs: 25 });
    let executeCalled = false;

    await expect(registry.runSingleFlight({
      key: 'acct-closed-scope',
      detach: () => {
        throw new Error('scope already closed');
      },
      execute: async () => {
        executeCalled = true;
        return 'never';
      },
    })).rejects.toThrow('scope already closed');

    expect(executeCalled).toBe(false);
    expect(registry.inFlightSize()).toBe(0);
  });

  test('absorbs late execute rejection after timeout wins with zero unhandledRejection', async () => {
    const registry = createOAuthFlightRegistry({ timeoutMs: 15 });
    const detachedTasks: Promise<void>[] = [];
    const detach = (worker: () => void | Promise<void>): void => {
      detachedTasks.push(Promise.resolve().then(worker));
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const gate = deferred<string>();
      await expect(registry.runSingleFlight({
        key: 'acct-late-reject',
        detach,
        execute: async () => await gate.promise,
      })).rejects.toBeInstanceOf(OAuthRefreshTimeoutError);

      // Reject after timeout already won the race.
      gate.reject(new Error('late network failure'));
      await Promise.all(detachedTasks);
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(unhandled).toEqual([]);
      expect(registry.inFlightSize()).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('resolveOAuthAccessToken and OAuthTokenRateLimitError', () => {
  test('returns cached usable token without minting, and recovers from invalid_grant sibling rotation', async () => {
    const registry = createOAuthFlightRegistry();
    let stored: OAuthAccountState<string, { readonly id: string }> = {
      account: { id: 'a1' },
      active: true,
      refreshToken: 'rt-1',
      accessToken: 'cached-token',
      accessTokenUsable: true,
    };

    const cached = await resolveOAuthAccessToken({
      registry,
      key: 'resolve-1',
      loadAccount: async () => stored,
      onUnrefreshable: () => { throw new Error('unrefreshable'); },
      mint: async () => { throw new Error('should not mint'); },
      persist: async minted => minted,
      isRefreshRaceError: () => false,
    });
    expect(cached).toEqual({ entry: 'cached-token', freshlyMinted: false });

    // Simulate stale token + sibling rotation causing invalid_grant on our mint.
    stored = {
      account: { id: 'a1' },
      active: true,
      refreshToken: 'rt-1',
      accessToken: null,
      accessTokenUsable: false,
    };
    let recoveredCalled = false;
    const recovered = await resolveOAuthAccessToken({
      registry,
      key: 'resolve-2',
      loadAccount: async () => stored,
      onUnrefreshable: () => { throw new Error('unrefreshable'); },
      mint: async () => {
        // Sibling wins rotation concurrently before our invalid_grant lands.
        stored = {
          account: { id: 'a1' },
          active: true,
          refreshToken: 'rt-2',
          accessToken: 'sibling-token',
          accessTokenUsable: true,
        };
        throw new Error('invalid_grant');
      },
      persist: async minted => minted,
      isRefreshRaceError: error => error instanceof Error && error.message === 'invalid_grant',
      onRefreshRaceRecovered: () => {
        recoveredCalled = true;
      },
    });
    expect(recoveredCalled).toBe(true);
    expect(recovered).toEqual({ entry: 'sibling-token', freshlyMinted: false });
  });

  test('does not coalesce concurrent force: true and force: false calls on the same key', async () => {
    const registry = createOAuthFlightRegistry();
    const detachedTasks: Promise<void>[] = [];
    const detach = (worker: () => void | Promise<void>): void => {
      detachedTasks.push(Promise.resolve().then(worker));
    };

    const lazyGate = deferred<OAuthAccountState<string, { readonly id: string }>>();
    const forceGate = deferred<string>();
    let loadCalls = 0;
    let mintCalls = 0;

    const lazyCall = resolveOAuthAccessToken({
      registry,
      key: 'acct-force-split',
      force: false,
      detach,
      loadAccount: async () => {
        loadCalls += 1;
        return await lazyGate.promise;
      },
      onUnrefreshable: () => { throw new Error('unrefreshable'); },
      mint: async () => {
        mintCalls += 1;
        return 'lazy-mint';
      },
      persist: async minted => minted,
      isRefreshRaceError: () => false,
    });

    const forceCall = resolveOAuthAccessToken({
      registry,
      key: 'acct-force-split',
      force: true,
      detach,
      loadAccount: async () => {
        loadCalls += 1;
        return {
          account: { id: 'a1' },
          active: true,
          refreshToken: 'rt-1',
          accessToken: 'cached-token',
          accessTokenUsable: true,
        };
      },
      onUnrefreshable: () => { throw new Error('unrefreshable'); },
      mint: async () => {
        mintCalls += 1;
        return await forceGate.promise;
      },
      persist: async minted => minted,
      isRefreshRaceError: () => false,
    });

    expect(registry.inFlightSize()).toBe(2);
    expect(loadCalls).toBe(2);

    lazyGate.resolve({
      account: { id: 'a1' },
      active: true,
      refreshToken: 'rt-1',
      accessToken: 'cached-token',
      accessTokenUsable: true,
    });
    forceGate.resolve('forced-fresh-token');

    expect(await lazyCall).toEqual({ entry: 'cached-token', freshlyMinted: false });
    expect(await forceCall).toEqual({ entry: 'forced-fresh-token', freshlyMinted: true });
    expect(mintCalls).toBe(1);
    await Promise.all(detachedTasks);
    expect(registry.inFlightSize()).toBe(0);
  });

  test('allows onUnrefreshable to return a fresh setup-token even when force is true', async () => {
    const registry = createOAuthFlightRegistry();
    const result = await resolveOAuthAccessToken({
      registry,
      key: 'acct-setup-token',
      force: true,
      loadAccount: async () => ({
        account: { id: 'setup-1' },
        active: true,
        refreshToken: null,
        accessToken: 'long-lived-setup-token',
        accessTokenUsable: true,
      }),
      onUnrefreshable: state => {
        if (state.accessToken !== null && state.accessTokenUsable) {
          return { entry: state.accessToken, freshlyMinted: false };
        }
        throw new Error('setup token expired');
      },
      mint: async () => { throw new Error('cannot mint setup-token'); },
      persist: async minted => minted,
      isRefreshRaceError: () => false,
    });

    expect(result).toEqual({ entry: 'long-lived-setup-token', freshlyMinted: false });
  });

  test('tags OAuthRefreshTimeoutError as a failover transport error', () => {
    const error = new OAuthRefreshTimeoutError(15_000);
    expect(isFailoverTransportError(error)).toBe(true);
    expect(isFailoverTransportError(new AggregateError([error]))).toBe(true);
  });

  test('preserves OAuth /token 429, Retry-After, buffered body, and dialStartedAt for rawErrorResponse mapping', () => {
    const jsonBody = { kind: 'json' as const, value: { error: 'rate_limit_exceeded' } };
    const rateLimitError = new OAuthTokenRateLimitError({
      status: 429,
      message: 'Rate limited',
      body: jsonBody,
      retryAfter: '45',
      headers: [['content-type', 'application/json']],
      dialStartedAt: 1234.5,
    });

    expect(isOAuthTokenRateLimitError(rateLimitError)).toBe(true);
    expect(rateLimitError.status).toBe(429);
    expect(rateLimitError.retryAfter).toBe('45');
    expect(rateLimitError.body).toEqual(jsonBody);
    expect(rateLimitError.dialStartedAt).toBe(1234.5);
    expect(getHeader(rateLimitError.headers, 'content-type')).toBe('application/json');
    expect(getHeader(rateLimitError.headers, 'retry-after')).toBe('45');

    const outcome = rawErrorResponse(
      { status: rateLimitError.status, headers: rateLimitError.headers },
      rateLimitError.body,
      rateLimitError.dialStartedAt,
    );
    expect(outcome['outbound.http.dialStartedAt']).toBe(1234.5);
    expect(outcome['outbound.http.head'].ok).toBe(true);
    if (outcome['outbound.http.head'].ok) {
      expect(outcome['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(outcome['outbound.http.head'].value.headers, 'content-type')).toBe('application/json');
      expect(getHeader(outcome['outbound.http.head'].value.headers, 'retry-after')).toBe('45');
    }
    expect(outcome.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: jsonBody },
    });

    const textBody = { kind: 'text' as const, text: 'slow down' };
    const directError = new OAuthTokenRateLimitError({
      status: 429,
      message: 'Rate limited text',
      body: textBody,
      retryAfter: '12',
    });
    expect(directError.status).toBe(429);
    expect(directError.retryAfter).toBe('12');
    expect(directError.body).toEqual(textBody);
    expect(directError.dialStartedAt).toBeUndefined();
    expect(getHeader(directError.headers, 'retry-after')).toBe('12');

    const direct = rawErrorResponse(
      { status: directError.status, headers: directError.headers },
      directError.body,
      directError.dialStartedAt,
    );
    expect('outbound.http.dialStartedAt' in direct).toBe(false);
    expect(direct['outbound.http.head'].ok).toBe(true);
    if (direct['outbound.http.head'].ok) {
      expect(direct['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(direct['outbound.http.head'].value.headers, 'retry-after')).toBe('12');
    }
    expect(direct.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: textBody },
    });

    const defaultError = new OAuthTokenRateLimitError({ message: 'Rate limited default' });
    expect(defaultError.status).toBe(429);
    expect(defaultError.retryAfter).toBeNull();
    expect(defaultError.headers).toEqual([]);
    expect(defaultError.body).toEqual({ kind: 'none' });
    expect(defaultError.dialStartedAt).toBeUndefined();

    const defaults = rawErrorResponse(
      { status: defaultError.status, headers: defaultError.headers },
      defaultError.body,
      defaultError.dialStartedAt,
    );
    expect('outbound.http.dialStartedAt' in defaults).toBe(false);
    expect(defaults['outbound.http.head'].ok).toBe(true);
    if (defaults['outbound.http.head'].ok) {
      expect(defaults['outbound.http.head'].value.status).toBe(429);
      expect(defaults['outbound.http.head'].value.headers).toEqual([]);
    }
    expect(defaults.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'none' } },
    });
  });
});
