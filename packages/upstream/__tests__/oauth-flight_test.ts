import { describe, expect, it, vi } from 'vitest';

import {
  abortReasonMessage,
  raceFlightWithSignal,
  readHeaderValue,
  startOAuthRefreshFlight,
  type DetachOAuthFlight,
  type InFlightOAuthRefresh,
} from '../src/oauth-flight.ts';
import { secret } from '@floway-dev/pipeline';

const createTestDetach = (): {
  readonly detach: DetachOAuthFlight;
  readonly callCount: () => number;
  readonly errors: unknown[];
  readonly settle: () => Promise<void>;
} => {
  const tasks: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  let calls = 0;
  return {
    detach: worker => {
      calls += 1;
      tasks.push(
        Promise.resolve()
          .then(worker)
          .catch(error => {
            errors.push(error);
          }),
      );
    },
    callCount: () => calls,
    errors,
    settle: async () => {
      await Promise.all(tasks);
    },
  };
};

describe('oauth-flight single-flight refresh', () => {
  it('attaches waitUntil only on the flight initiator and keeps coalesced waiters isolated', async () => {
    const registry = new Map<string, InFlightOAuthRefresh<string>>();
    const gate = Promise.withResolvers<string>();
    const initiatorDetach = createTestDetach();

    const flight = startOAuthRefreshFlight(registry, 'up-1', () => gate.promise, {
      detach: initiatorDetach.detach,
    });
    expect(initiatorDetach.callCount()).toBe(1);
    expect(registry.get('up-1')).toBe(flight);

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const waitA = raceFlightWithSignal(flight, controllerA.signal);
    const waitB = raceFlightWithSignal(flight, controllerB.signal);
    expect(initiatorDetach.callCount()).toBe(1);

    // Initiator aborts early; coalesced waiter B stays and observes the result.
    controllerA.abort(new Error('request A cancelled'));
    expect(await waitA).toEqual({ ok: false, aborted: true });

    gate.resolve('fresh-token');
    expect(await waitB).toEqual({ ok: true, value: 'fresh-token' });
    expect(registry.has('up-1')).toBe(false);

    await initiatorDetach.settle();
    expect(initiatorDetach.errors).toEqual([]);
  });

  it('routes rejection to initiator detach only when every active waiter aborted before settlement', async () => {
    const boom = new Error('oauth server 500');

    // Case 1: Initiator aborts, coalesced waiter B stays -> B observes boom, detach does NOT double-report.
    {
      const registry = new Map<string, InFlightOAuthRefresh<string>>();
      const gate = Promise.withResolvers<string>();
      const initiatorDetach = createTestDetach();
      const flight = startOAuthRefreshFlight(registry, 'up-1', () => gate.promise, {
        detach: initiatorDetach.detach,
      });

      const controllerA = new AbortController();
      const controllerB = new AbortController();
      const waitA = raceFlightWithSignal(flight, controllerA.signal);
      const waitB = raceFlightWithSignal(flight, controllerB.signal);

      controllerA.abort();
      expect(await waitA).toEqual({ ok: false, aborted: true });

      gate.reject(boom);
      await expect(waitB).rejects.toBe(boom);
      expect(registry.has('up-1')).toBe(false);

      await initiatorDetach.settle();
      expect(initiatorDetach.errors).toEqual([]);
    }

    // Case 2: Both initiator and coalesced waiter abort -> initiator detach reports boom to waitUntil once.
    {
      const registry = new Map<string, InFlightOAuthRefresh<string>>();
      const gate = Promise.withResolvers<string>();
      const initiatorDetach = createTestDetach();
      const flight = startOAuthRefreshFlight(registry, 'up-2', () => gate.promise, {
        detach: initiatorDetach.detach,
      });

      const controllerA = new AbortController();
      const controllerB = new AbortController();
      const waitA = raceFlightWithSignal(flight, controllerA.signal);
      const waitB = raceFlightWithSignal(flight, controllerB.signal);

      controllerA.abort();
      controllerB.abort();
      expect(await waitA).toEqual({ ok: false, aborted: true });
      expect(await waitB).toEqual({ ok: false, aborted: true });

      gate.reject(boom);
      await initiatorDetach.settle();
      expect(registry.has('up-2')).toBe(false);
      expect(initiatorDetach.errors).toEqual([boom]);
    }
  });

  it('propagates original rejections without detach and cleans up map entries without unhandled rejections on early abort', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // Case 1: Control-plane caller without detach or signal observes original rejection directly.
      {
        const registry = new Map<string, InFlightOAuthRefresh<string>>();
        const gate = Promise.withResolvers<string>();
        const authError = new Error('invalid_grant');

        const flight = startOAuthRefreshFlight(registry, 'cp-1', () => gate.promise);
        const waiting = raceFlightWithSignal(flight, undefined);

        gate.reject(authError);
        await expect(waiting).rejects.toBe(authError);
        expect(registry.has('cp-1')).toBe(false);
      }

      // Case 2: Caller without detach aborts its signal early; subsequent rejection cleans up map with zero unhandledRejection.
      {
        const registry = new Map<string, InFlightOAuthRefresh<string>>();
        const gate = Promise.withResolvers<string>();
        const lateError = new Error('late network error');

        const flight = startOAuthRefreshFlight(registry, 'cp-2', () => gate.promise);
        const controller = new AbortController();
        const waiting = raceFlightWithSignal(flight, controller.signal);

        controller.abort();
        expect(await waiting).toEqual({ ok: false, aborted: true });
        expect(registry.has('cp-2')).toBe(true);

        gate.reject(lateError);
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        expect(registry.has('cp-2')).toBe(false);
      }

      // Case 3: Two waiters without detach; first aborts early, second still receives exact rejection.
      {
        const registry = new Map<string, InFlightOAuthRefresh<string>>();
        const gate = Promise.withResolvers<string>();
        const sharedError = new Error('shared failure');

        const flight = startOAuthRefreshFlight(registry, 'cp-3', () => gate.promise);
        const controller1 = new AbortController();
        const controller2 = new AbortController();
        const wait1 = raceFlightWithSignal(flight, controller1.signal);
        const wait2 = raceFlightWithSignal(flight, controller2.signal);

        controller1.abort();
        expect(await wait1).toEqual({ ok: false, aborted: true });

        gate.reject(sharedError);
        await expect(wait2).rejects.toBe(sharedError);
        expect(registry.has('cp-3')).toBe(false);
      }

      // Case 4: Pre-aborted signal on a non-detached flight rejects with zero unhandledRejection.
      {
        const registry = new Map<string, InFlightOAuthRefresh<string>>();
        const gate = Promise.withResolvers<string>();
        const preAbortedError = new Error('pre-aborted non-detached failure');

        const flight = startOAuthRefreshFlight(registry, 'cp-4', () => gate.promise);
        const controller = new AbortController();
        controller.abort();
        expect(await raceFlightWithSignal(flight, controller.signal)).toEqual({ ok: false, aborted: true });

        gate.reject(preAbortedError);
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        expect(registry.has('cp-4')).toBe(false);
        expect(flight.rejectionObserved).toBe(false);
      }

      await new Promise<void>(resolve => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reports rejection to waitUntil when sole waiter aborts on the same turn as rejection or sync throw', async () => {
    // Async reject followed by same-turn abort before microtask reactions run.
    {
      const registry = new Map<string, InFlightOAuthRefresh<string>>();
      const gate = Promise.withResolvers<string>();
      const boom = new Error('same-turn async reject');
      const initiatorDetach = createTestDetach();

      const flight = startOAuthRefreshFlight(registry, 'race-async', () => gate.promise, {
        detach: initiatorDetach.detach,
      });
      const controller = new AbortController();
      const waiting = raceFlightWithSignal(flight, controller.signal);

      gate.reject(boom);
      controller.abort();

      expect(await waiting).toEqual({ ok: false, aborted: true });
      await initiatorDetach.settle();
      expect(initiatorDetach.errors).toEqual([boom]);
    }

    // Synchronous throw in run() followed by same-turn abort before await yields.
    {
      const registry = new Map<string, InFlightOAuthRefresh<string>>();
      const boom = new Error('same-turn sync throw');
      const initiatorDetach = createTestDetach();

      const flight = startOAuthRefreshFlight(
        registry,
        'race-sync',
        () => {
          throw boom;
        },
        { detach: initiatorDetach.detach },
      );
      const controller = new AbortController();
      const waiting = raceFlightWithSignal(flight, controller.signal);
      controller.abort();

      expect(await waiting).toEqual({ ok: false, aborted: true });
      await initiatorDetach.settle();
      expect(initiatorDetach.errors).toEqual([boom]);
    }
  });

  it('does not leak a registry entry when run() throws synchronously and preserves custom flight fields', async () => {
    interface TaggedFlight extends InFlightOAuthRefresh<string> {
      readonly accountId: string;
    }

    const syncError = new Error('sync boom');
    const registry = new Map<string, TaggedFlight>();
    const flight = startOAuthRefreshFlight<string, TaggedFlight>(
      registry,
      'sync-1',
      () => {
        throw syncError;
      },
      { createFlight: base => ({ ...base, accountId: 'acct-9' }) },
    );

    expect(flight.accountId).toBe('acct-9');
    expect(registry.has('sync-1')).toBe(false);
    await expect(raceFlightWithSignal(flight, undefined)).rejects.toBe(syncError);
    expect(flight.rejectionObserved).toBe(true);

    // Pre-aborted signal short-circuits without marking rejectionObserved.
    const gate = Promise.withResolvers<string>();
    const live = startOAuthRefreshFlight(registry, 'live-1', () => gate.promise, {
      createFlight: base => ({ ...base, accountId: 'acct-10' }),
    });
    const aborted = new AbortController();
    aborted.abort();
    expect(await raceFlightWithSignal(live, aborted.signal)).toEqual({ ok: false, aborted: true });
    expect(live.rejectionObserved).toBe(false);
    gate.resolve('ok');
    expect(await live.promise).toBe('ok');
    expect(registry.has('live-1')).toBe(false);
  });

  it('formats abort reasons safely and reads Headers and HttpHeaders without revealing Secrets', () => {
    expect(abortReasonMessage('plain')).toBe('plain');
    expect(abortReasonMessage(new Error('timed out'))).toBe('timed out');
    expect(abortReasonMessage(new Error(''))).toBe('Error');
    expect(abortReasonMessage(Symbol('cancel'))).toBe('Symbol(cancel)');
    expect(abortReasonMessage(Object.create(null))).toBe('[object Object]');

    const webHeaders = new Headers({ 'X-Rate-Limit': '42' });
    expect(readHeaderValue(webHeaders, 'x-rate-limit')).toBe('42');
    expect(readHeaderValue(webHeaders, 'x-missing')).toBeNull();

    const tupleHeaders = [
      ['X-Quota', 'first'],
      ['authorization', secret('bearer-top-secret')],
      ['x-quota', 'second'],
    ] as const;
    expect(readHeaderValue(tupleHeaders, 'x-quota')).toBe('first, second');
    expect(readHeaderValue(tupleHeaders, 'authorization')).toBeNull();
    expect(vi.isMockFunction(readHeaderValue)).toBe(false);
  });
});
