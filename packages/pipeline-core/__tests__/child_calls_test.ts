import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  createHostScope,
  defineSpace,
  required,
} from '../src/index.ts';
import type { BackgroundErrorSource, Resource } from '../src/index.ts';

describe('Floway child calls, failover, cancellation, and leaks', () => {
  it('discards losing failover candidates holding single and array composite resources via cancel(call, reason)', async () => {
    interface PrimaryOutcome {
      readonly kind: 'resource' | 'retry';
      readonly resource: Resource<{ read: () => string }>;
    }
    interface SideBundle {
      readonly sideResources: readonly Resource<number>[];
    }

    const space = defineSpace<
      { candidates: readonly string[]; candidate: string },
      { outcome: PrimaryOutcome; bundle: SideBundle }
    >();

    const abortedCandidates: string[] = [];
    const disposed: string[] = [];

    const failover = space.defineStage({
      name: 'failover',
      needs: { candidates: required },
      through: {
        request: { provides: { candidate: required }, consumes: ['candidates'] },
        response: { needs: { outcome: required, bundle: required } },
      },
      execute: async (facts, scope) => {
        const { candidates, ...rest } = facts;
        for (let i = 0; i < candidates.length; i += 1) {
          const call = scope.next({ ...rest, candidate: candidates[i]! });
          const res = await call;
          if (res.outcome.kind === 'retry' && i + 1 < candidates.length) {
            scope.cancel(call, 'retry-next');
            continue;
          }
          return res;
        }
        throw new Error('unreachable');
      },
    });

    const provider = space.defineStage({
      name: 'provider',
      needs: { candidate: required },
      returns: { outcome: required, bundle: required },
      execute: async (facts, scope) => {
        const primary = scope.createResource({
          setup: ({ scope: childScope, control }) => ({
            open: () => ({
              read: () => {
                control.finish();
                disposed.push(`primary:${facts.candidate}`);
                return `${facts.candidate}-chunk`;
              },
            }),
            dispose: () => {
              if (childScope.signal.aborted) abortedCandidates.push(facts.candidate);
              disposed.push(`primary:${facts.candidate}`);
            },
          }),
        });
        const aux1 = scope.createResource({
          setup: () => ({
            open: () => 1,
            dispose: () => { disposed.push(`aux1:${facts.candidate}`); },
          }),
        });
        const aux2 = scope.createResource({
          setup: () => ({
            open: () => 2,
            dispose: () => { disposed.push(`aux2:${facts.candidate}`); },
          }),
        });
        return {
          outcome: carryResources({
            kind: facts.candidate === 'first' ? 'retry' : 'resource',
            resource: primary,
          }, primary),
          bundle: carryResources({
            sideResources: [aux1, aux2],
          }, [aux1, aux2]),
        };
      },
    });

    const compiled = compile(space.compose('failover-composite', {
      entry: { candidates: required },
      exit: { outcome: required, bundle: required },
      stages: [failover],
      tail: provider,
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
    });

    const call = host.run(compiled, { candidates: ['first', 'second'] }, { services: {} });
    const res = await call;
    const chunk = host.open(res.outcome.resource).read();
    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(chunk).toBe('second-chunk');
    expect(abortedCandidates).toContain('first');
    expect(disposed).toEqual(expect.arrayContaining([
      'primary:first', 'aux1:first', 'aux2:first',
      'primary:second', 'aux1:second', 'aux2:second',
    ]));
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
  });

  it('supports 401 retry discarding prior call before retrying or returning in-place', async () => {
    const space = defineSpace<
      { token: string; mode: 'retry-ok' | 'refresh-429' },
      { status: number; body: string }
    >();

    const authRetry = space.defineStage({
      name: 'auth-retry',
      needs: { token: required, mode: required },
      through: {
        request: { provides: { token: required } },
        response: { needs: { status: required } },
      },
      returns: { status: required, body: required },
      execute: async (facts, scope) => {
        const firstCall = scope.next(facts);
        const firstRes = await firstCall;
        if (firstRes.status !== 401) return firstRes;

        if (facts.mode === 'refresh-429') {
          scope.discard(firstCall);
          return { status: 429, body: 'rate-limited' };
        }

        scope.cancel(firstCall);
        return await scope.next({ ...facts, token: 'refreshed' });
      },
    });

    const httpEnd = space.defineStage({
      name: 'http-end',
      needs: { token: required },
      returns: { status: required, body: required },
      execute: async facts => (
        facts.token === 'expired'
          ? { status: 401, body: 'unauthorized' }
          : { status: 200, body: `ok:${facts.token}` }
      ),
    });

    const compiled = compile(space.compose('auth-retry', {
      entry: { token: required, mode: required },
      exit: { status: required, body: required },
      stages: [authRetry],
      tail: httpEnd,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });

    const callRetry = host.run(compiled, { token: 'expired', mode: 'retry-ok' }, { services: {} });
    expect(await callRetry).toEqual({ status: 200, body: 'ok:refreshed' });
    host.cancel(callRetry);

    const call429 = host.run(compiled, { token: 'expired', mode: 'refresh-429' }, { services: {} });
    expect(await call429).toEqual({ status: 429, body: 'rate-limited' });
    host.cancel(call429);

    host.close();
  });

  it('propagates parent cancellation with original reason via AbortSignal.any, releases completed I/O listeners, and separates void abort() from cancel()', async () => {
    const space = defineSpace<{ mode: 'hang' | 'fast' }, { ok: boolean }>();
    let activeListeners = 0;
    let observedSignal: AbortSignal | null = null;
    let releaseFast!: () => void;
    const fastGate = new Promise<void>(resolve => { releaseFast = resolve; });

    const ioEnd = space.defineStage({
      name: 'fake-io',
      needs: { mode: required },
      returns: { ok: required },
      execute: async (facts, scope) => {
        observedSignal = scope.signal;
        const onAbort = (): void => {};
        scope.signal.addEventListener('abort', onAbort);
        activeListeners += 1;
        try {
          if (facts.mode === 'fast') {
            await fastGate;
            return { ok: true };
          }
          return await new Promise<{ ok: boolean }>(resolve => {
            const done = (): void => { resolve({ ok: false }); };
            if (scope.signal.aborted) { done(); return; }
            scope.signal.addEventListener('abort', done, { once: true });
          });
        } finally {
          scope.signal.removeEventListener('abort', onAbort);
          activeListeners -= 1;
        }
      },
    });

    const compiled = compile(space.compose('io-cancel', {
      entry: { mode: required },
      exit: { ok: required },
      tail: ioEnd,
    }));

    // 1. Completed child releases listeners; retained unaborted signal reflects later parent abort; abort(settledCall) returns void and is idempotent.
    const parent1 = new AbortController();
    const host1 = createHostScope({ signal: parent1.signal, waitUntil: () => {}, assertions: true });
    const fastCall = host1.run(compiled, { mode: 'fast' }, { services: {} });
    releaseFast();
    expect(await fastCall).toEqual({ ok: true });
    expect(activeListeners).toBe(0);
    expect(observedSignal!.aborted).toBe(false);

    const abortReason = new Error('client-gone');
    parent1.abort(abortReason);
    expect(observedSignal!.aborted).toBe(true);
    expect(observedSignal!.reason).toBe(abortReason);

    // Calling abort(settledCall) multiple times returns void without discarding; cancel() then aborts and discards.
    expect(host1.abort(fastCall, 'first-reason')).toBeUndefined();
    host1.cancel(fastCall, 'second-reason');
    host1.close();

    // 2. Active child receives parent abort reason directly via AbortSignal.any.
    const parent2 = new AbortController();
    const host2 = createHostScope({ signal: parent2.signal, waitUntil: () => {}, assertions: true });
    const hangCall = host2.run(compiled, { mode: 'hang' }, { services: {} });
    const cancelReason = new Error('timeout-abort');
    parent2.abort(cancelReason);
    expect(await hangCall).toEqual({ ok: false });
    expect(observedSignal!.reason).toBe(cancelReason);
    expect(activeListeners).toBe(0);
    host2.cancel(hangCall);
    host2.close();
  });

  it('separates per-direction same-named keys and handles plain native Promise call discard across pending, fulfilled, and already-rejected states', async () => {
    // Same key name `payload` has string type in request and number type in response.
    const space = defineSpace<{ payload: string; action: 'pending-panic' | 'pending-late-resource' | 'rejected' }, { payload: number }>();

    const latePanic = new Error('late-pending-panic', { cause: 'io-reset' });
    let releasePending!: () => void;
    let pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    let lateResourceDisposed = false;

    const childSpace = defineSpace<
      { action: 'pending-panic' | 'pending-late-resource' | 'rejected' },
      { payload: number; lateResource?: Resource<number> }
    >();

    const childEnd = childSpace.defineStage({
      name: 'child-end',
      needs: { action: required },
      returns: { payload: required, lateResource: required },
      execute: async (facts, scope) => {
        if (facts.action === 'rejected') throw new Error('immediate-reject');
        await pendingGate;
        if (facts.action === 'pending-panic') throw latePanic;
        const lateResource = scope.createResource({
          setup: () => ({
            open: () => 1,
            dispose: async () => {
              await Promise.resolve();
              lateResourceDisposed = true;
            },
          }),
        });
        return { payload: 77, lateResource };
      },
    });
    const childCompiled = compile(childSpace.compose('child-discard', {
      entry: { action: required },
      exit: { payload: required, lateResource: required },
      tail: childEnd,
    }));

    const driver = space.defineStage({
      name: 'driver',
      needs: { payload: required, action: required },
      returns: { payload: required },
      execute: async (facts, scope) => {
        const sub = scope.run(childCompiled, { action: facts.action }, { services: {} });
        expect(Object.getPrototypeOf(sub)).toBe(Promise.prototype);

        // Invalid call key panics.
        expect(() => scope.abort(Promise.resolve({}))).toThrow(/Invalid call key/);
        expect(() => scope.cancel(Promise.resolve({}))).toThrow(/Invalid call key/);
        expect(() => scope.discard(Promise.resolve({}))).toThrow(/Invalid or already-discarded call/);

        if (facts.action === 'rejected') {
          await expect(sub).rejects.toThrow('immediate-reject');
          // Discarding an already-rejected call is a no-op on resources and waitUntil.
          scope.discard(sub);
          return { payload: facts.payload.length };
        }

        // Discard while pending!
        scope.discard(sub);
        return { payload: facts.payload.length * 10 };
      },
    });

    const compiled = compile(space.compose('driver-discard', {
      entry: { payload: required, action: required },
      exit: { payload: required },
      tail: driver,
    }));

    // 1. Already-rejected discard: zero waitUntil tasks and zero background errors.
    const bgRejected: Promise<unknown>[] = [];
    const errorsRejected: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const hostRej = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRejected.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { errorsRejected.push({ error, source }); },
    });
    const cRej = hostRej.run(compiled, { payload: 'abcd', action: 'rejected' }, { services: {} });
    expect(await cRej).toEqual({ payload: 4 });
    hostRej.cancel(cRej);
    hostRej.close();
    expect(bgRejected).toHaveLength(0);
    expect(errorsRejected).toHaveLength(0);

    // 2. Pending discard followed by late panic -> routed to waitUntil and onBackgroundError with original error.
    const bgPanic: Promise<unknown>[] = [];
    const errorsPanic: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const hostPanic = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { errorsPanic.push({ error, source }); },
    });
    const cPanic = hostPanic.run(compiled, { payload: 'hi', action: 'pending-panic' }, { services: {} });
    expect(await cPanic).toEqual({ payload: 20 });
    releasePending();
    hostPanic.cancel(cPanic);
    hostPanic.close();
    const settledPanic = await Promise.allSettled(bgPanic);
    expect(settledPanic).toEqual([{ status: 'rejected', reason: latePanic }]);
    expect(errorsPanic).toContainEqual({
      error: latePanic,
      source: 'discarded-call',
    });

    // 3. Pending discard followed by late fulfilled resource -> late resource disposed in place.
    pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const bgLate: Promise<unknown>[] = [];
    const hostLate = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgLate.push(p); },
      assertions: true,
    });
    const cLate = hostLate.run(compiled, { payload: 'xyz', action: 'pending-late-resource' }, { services: {} });
    expect(await cLate).toEqual({ payload: 30 });
    releasePending();
    hostLate.cancel(cLate);
    hostLate.close();
    const settledLate = await Promise.allSettled(bgLate);
    expect(settledLate.every(r => r.status === 'fulfilled')).toBe(true);
    expect(lateResourceDisposed).toBe(true);
  });

  it('surfaces unawaited rejection on non-discarded calls via native unhandledRejection', async () => {
    const space = defineSpace<Record<never, never>, { ok: boolean }>();
    const boom = new Error('unawaited-native-rejection');
    const failing = space.defineStage({
      name: 'failing',
      returns: { ok: required },
      execute: async () => { throw boom; },
    });
    const compiled = compile(space.compose('failing', { entry: {}, exit: { ok: required }, tail: failing }));

    const observed: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      observed.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    try {
      const call = host.run(compiled, {}, { services: {} });
      // Do NOT await or discard `call` yet; allow microtask + macrotask turn for native unhandledRejection.
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observed).toContain(boom);
      host.discard(call);
      host.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('panics on normal-exit leaks (N > 1, undiscarded pending/rejected/run, missing returns, host close leak)', async () => {
    const space = defineSpace<{ bug: string }, { ok: boolean }>();
    const subCompiled = compile(space.compose('sub', {
      entry: { bug: required },
      exit: { ok: required },
      tail: space.defineStage({
        name: 'sub-end',
        needs: { bug: required },
        returns: { ok: required },
        execute: async facts => {
          if (facts.bug === 'rejected') throw new Error('sub-fail');
          if (facts.bug === 'pending') await new Promise(resolve => setTimeout(resolve, 20));
          return { ok: true };
        },
      }),
    }));

    const leakyThrough = space.defineStage({
      name: 'leaky-through',
      needs: { bug: required },
      through: { response: { needs: { ok: required } } },
      execute: async (facts, scope) => {
        if (facts.bug === 'two-continuations') {
          await scope.next(facts);
          return await scope.next(facts);
        }
        if (facts.bug === 'no-return-decl') {
          const c = scope.next(facts);
          await c;
          scope.discard(c);
          return { ok: true };
        }
        if (facts.bug === 'undiscarded-run') {
          const r = scope.run(subCompiled, { bug: 'ok' }, { services: {} });
          await r;
          return await scope.next(facts);
        }
        if (facts.bug === 'undiscarded-pending') {
          void scope.next(facts);
          return { ok: true };
        }
        if (facts.bug === 'undiscarded-rejected') {
          const c = scope.next(facts);
          try { await c; } catch { /* forgot to discard */ }
          return { ok: true };
        }
        return await scope.next(facts);
      },
    });

    const end = space.defineStage({
      name: 'end',
      needs: { bug: required },
      returns: { ok: required },
      execute: async facts => {
        if (facts.bug === 'undiscarded-rejected') throw new Error('child-err');
        if (facts.bug === 'undiscarded-pending') await new Promise(resolve => setTimeout(resolve, 5));
        return { ok: true };
      },
    });

    const compiled = compile(space.compose('leaks', {
      entry: { bug: required },
      exit: { ok: required },
      stages: [leakyThrough],
      tail: end,
    }));

    const cases: Array<[string, RegExp]> = [
      ['two-continuations', /2 undiscarded fulfilled continuations/],
      ['no-return-decl', /without a returns declaration/],
      ['undiscarded-run', /undiscarded scope\.run/],
      ['undiscarded-pending', /undiscarded pending child call/],
      ['undiscarded-rejected', /undiscarded rejected child call/],
    ];

    for (const [bug, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
      const call = host.run(compiled, { bug }, { services: {} });
      await expect(call).rejects.toThrow(pattern);
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
    }

    // Undiscarded root run triggers leak panic on host.close().
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const forgotten = hostLeak.run(compiled, { bug: 'clean' }, { services: {} });
    await forgotten;
    expect(() => hostLeak.close()).toThrow(/undiscarded run/);
  });
});
