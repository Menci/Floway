import { describe, expect, it } from 'vitest';

import type { Resource } from '../../../src/core/resource.ts';
import { createScopedResource } from '../../../src/core/runtime/host.ts';
import type { BackgroundErrorSource } from '../../../src/core/scope.ts';
import {
  carryResources,
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineStep,
  defineTerminal,
  required,
  service,
} from '../../../src/index.ts';

describe('Floway child calls, failover, cancellation, and leaks', () => {
  it('cancels losing failover candidates holding single and array composite resources via cancel(call)', async () => {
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

    const failover = defineStep({
      name: 'failover',
      request: {
        needs: { candidates: required<readonly string[]>() },
        provides: { candidate: required<string>() },
        consumes: ['candidates'],
      },
      response: { needs: { outcome: required<PrimaryOutcome>(), bundle: required<SideBundle>() } },
      execute: async (req, scope) => {
        const { candidates, ...rest } = req;
        for (let i = 0; i < candidates.length; i += 1) {
          const call = scope.next({ ...rest, candidate: candidates[i]! });
          const res = await call;
          if (res.outcome.kind === 'retry' && i + 1 < candidates.length) {
            scope.cancel(call);
            continue;
          }
          return res;
        }
        throw new Error('unreachable');
      },
    });

    const provider = defineTerminal({
      name: 'provider',
      request: { candidate: required<string>() },
      response: { outcome: required<PrimaryOutcome>(), bundle: required<SideBundle>() },
      execute: async (req, scope) => {
        const primary = createScopedResource(scope, {
          setup: ({ scope: childScope, control }) => ({
            open: () => ({
              read: () => {
                control.finish();
                disposed.push(`primary:${req.candidate}`);
                return `${req.candidate}-chunk`;
              },
            }),
            dispose: () => {
              if (childScope.signal.aborted) abortedCandidates.push(req.candidate);
              disposed.push(`primary:${req.candidate}`);
            },
          }),
        });
        const aux1 = createScopedResource(scope, {
          setup: () => ({
            open: () => 1,
            dispose: () => { disposed.push(`aux1:${req.candidate}`); },
          }),
        });
        const aux2 = createScopedResource(scope, {
          setup: () => ({
            open: () => 2,
            dispose: () => { disposed.push(`aux2:${req.candidate}`); },
          }),
        });
        return {
          outcome: carryResources({
            kind: req.candidate === 'first' ? 'retry' : 'resource',
            resource: primary,
          }, primary),
          bundle: carryResources({
            sideResources: [aux1, aux2],
          }, [aux1, aux2]),
        };
      },
    });

    const compiled = compile(compose({
      name: 'failover-composite',
      spaces: [space],
      request: { candidates: required },
      response: { outcome: required, bundle: required },
      stages: [failover, provider],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });

    const call = host.run(compiled, { candidates: ['first', 'second'] }, {});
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

  it('supports 401 retry cancelling prior call before retrying or short-circuiting', async () => {
    const space = defineSpace<
      { token: string; mode: 'retry-ok' | 'refresh-429' },
      { status: number; body: string }
    >();

    const authRetry = defineStep({
      name: 'auth-retry',
      request: {
        needs: { token: required<string>(), mode: required<'retry-ok' | 'refresh-429'>() },
        provides: { token: required<string>() },
      },
      response: { needs: { status: required<number>() } },
      shortCircuit: { status: required<number>(), body: required<string>() },
      execute: async (req, scope) => {
        const firstCall = scope.next(req);
        const firstRes = await firstCall;
        if (firstRes.status !== 401) return firstRes;

        scope.cancel(firstCall);
        if (req.mode === 'refresh-429') {
          return { status: 429, body: 'rate-limited' };
        }
        return await scope.next({ ...req, token: 'refreshed' });
      },
    });

    const httpEnd = defineTerminal({
      name: 'http-end',
      request: { token: required<string>() },
      response: { status: required<number>(), body: required<string>() },
      execute: async req => (
        req.token === 'expired'
          ? { status: 401, body: 'unauthorized' }
          : { status: 200, body: `ok:${req.token}` }
      ),
    });

    const compiled = compile(compose({
      name: 'auth-retry',
      spaces: [space],
      request: { token: required, mode: required },
      response: { status: required, body: required },
      stages: [authRetry, httpEnd],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });

    const callRetry = host.run(compiled, { token: 'expired', mode: 'retry-ok' }, {});
    expect(await callRetry).toEqual({ status: 200, body: 'ok:refreshed' });
    host.cancel(callRetry);

    const call429 = host.run(compiled, { token: 'expired', mode: 'refresh-429' }, {});
    expect(await call429).toEqual({ status: 429, body: 'rate-limited' });
    host.cancel(call429);

    host.close();
  });

  it('propagates parent cancellation with original reason via AbortSignal.any, releases completed I/O listeners, and aborts via cancel(call)', async () => {
    const space = defineSpace<{ mode: 'hang' | 'fast' }, { ok: boolean }>();
    let activeListeners = 0;
    let observedSignal: AbortSignal | null = null;
    let releaseFast!: () => void;
    const fastGate = new Promise<void>(resolve => { releaseFast = resolve; });

    const ioEnd = defineTerminal({
      name: 'fake-io',
      request: { mode: required<'hang' | 'fast'>() },
      response: { ok: required<boolean>() },
      execute: async (req, scope) => {
        observedSignal = scope.signal;
        const onAbort = (): void => {};
        scope.signal.addEventListener('abort', onAbort);
        activeListeners += 1;
        try {
          if (req.mode === 'fast') {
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

    const compiled = compile(compose({
      name: 'io-cancel',
      spaces: [space],
      request: { mode: required },
      response: { ok: required },
      stages: [ioEnd],
    }));

    // 1. Completed child releases listeners; retained unaborted signal reflects later parent abort; double cancel throws.
    const parent1 = new AbortController();
    const host1 = createHostScope({ signal: parent1.signal, waitUntil: () => {} });
    const fastCall = host1.run(compiled, { mode: 'fast' }, {});
    releaseFast();
    expect(await fastCall).toEqual({ ok: true });
    expect(activeListeners).toBe(0);
    expect(observedSignal!.aborted).toBe(false);

    const abortReason = new Error('client-gone');
    parent1.abort(abortReason);
    expect(observedSignal!.aborted).toBe(true);
    expect(observedSignal!.reason).toBe(abortReason);

    host1.cancel(fastCall);
    expect(() => host1.cancel(fastCall)).toThrow(/Invalid or already-cancelled call/);
    host1.close();

    // 2. Active child receives parent abort reason directly via AbortSignal.any.
    const parent2 = new AbortController();
    const host2 = createHostScope({ signal: parent2.signal, waitUntil: () => {} });
    const hangCall = host2.run(compiled, { mode: 'hang' }, {});
    const cancelReason = new Error('timeout-abort');
    parent2.abort(cancelReason);
    expect(await hangCall).toEqual({ ok: false });
    expect(observedSignal!.reason).toBe(cancelReason);
    expect(activeListeners).toBe(0);
    host2.cancel(hangCall);
    host2.close();

    // 3. host.cancel(pendingCall) aborts the child's own signal directly.
    const host3 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const pendingCall = host3.run(compiled, { mode: 'hang' }, {});
    expect(observedSignal!.aborted).toBe(false);
    host3.cancel(pendingCall);
    expect(observedSignal!.aborted).toBe(true);
    expect(await pendingCall).toEqual({ ok: false });
    host3.close();

    // 4. Multi-hop continuation release preserves cancellation propagation to materialized leaf signals
    //    both for outer `scope.cancel(firstCall)` retries and for later parent aborts before host close.
    const hopSignals: AbortSignal[] = [];
    let attempt = 0;
    const outerRetry = defineStep({
      name: 'outer-retry',
      response: { needs: { ok: required<boolean>() } },
      execute: async (req, scope) => {
        const first = scope.next(req);
        expect(await first).toEqual({ ok: false });
        scope.cancel(first);
        expect(hopSignals[0]!.aborted).toBe(true);
        return await scope.next(req);
      },
    });
    const middleHop = defineStep({
      name: 'middle-hop',
      execute: async (req, scope) => await scope.next(req),
    });
    const leafCapture = defineTerminal({
      name: 'leaf-capture',
      request: { mode: required<'hang' | 'fast'>() },
      response: { ok: required<boolean>() },
      execute: async (_req, scope) => {
        attempt += 1;
        hopSignals.push(scope.signal);
        return { ok: attempt === 2 };
      },
    });
    const multiHop = compile(compose({
      name: 'multi-hop-cancel',
      spaces: [space],
      request: { mode: required },
      response: { ok: required },
      stages: [outerRetry, middleHop, leafCapture],
    }));

    const parent4 = new AbortController();
    const host4 = createHostScope({ signal: parent4.signal, waitUntil: () => {} });
    const multiCall = host4.run(multiHop, { mode: 'fast' }, {});
    expect(await multiCall).toEqual({ ok: true });
    expect(hopSignals).toHaveLength(2);
    expect(hopSignals[0]!.aborted).toBe(true);
    expect(hopSignals[1]!.aborted).toBe(false);

    const lateReason = new Error('multi-hop-parent-abort');
    parent4.abort(lateReason);
    expect(hopSignals[1]!.aborted).toBe(true);
    expect(hopSignals[1]!.reason).toBe(lateReason);
    host4.cancel(multiCall);
    host4.close();
  });

  it('separates per-direction same-named keys, restricts discard() to Resources, and handles cancel(call) across pending, fulfilled, and already-rejected states', async () => {
    type CancelAction = 'pending-panic' | 'pending-late-resource' | 'rejected';
    // Same key name `payload` has string type in request and number type in response.
    const space = defineSpace<{ payload: string; action: CancelAction }, { payload: number }>();

    const latePanic = new Error('late-pending-panic', { cause: 'io-reset' });
    let releasePending!: () => void;
    let pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    let lateResourceDisposed = false;

    const childSpace = defineSpace<
      { action: CancelAction },
      { payload: number; lateResource?: Resource<number> }
    >();

    const childEnd = defineTerminal({
      name: 'child-end',
      request: { action: required<CancelAction>() },
      response: { payload: required<number>(), lateResource: required<Resource<number>>() },
      execute: async (req, scope) => {
        if (req.action === 'rejected') throw new Error('immediate-reject');
        await pendingGate;
        if (req.action === 'pending-panic') throw latePanic;
        const lateResource = createScopedResource(scope, {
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
    const childCompiled = compile(compose({
      name: 'child-cancel',
      spaces: [childSpace],
      request: { action: required },
      response: { payload: required, lateResource: required },
      stages: [childEnd],
    }));

    const driver = defineTerminal({
      name: 'driver',
      request: { payload: required<string>(), action: required<CancelAction>() },
      response: { payload: required<number>() },
      execute: async (req, scope) => {
        const sub = scope.run(childCompiled, { action: req.action }, {});
        expect(Object.getPrototypeOf(sub)).toBe(Promise.prototype);

        // Invalid call key panics; discard only accepts Resource handles.
        expect(() => scope.cancel(Promise.resolve({}))).toThrow(/Invalid or already-cancelled call/);
        // @ts-expect-error discard accepts only Resource handles, not Promise calls
        expect(() => scope.discard(sub)).toThrow(/Invalid Resource passed to discard/);

        if (req.action === 'rejected') {
          await expect(sub).rejects.toThrow('immediate-reject');
          // Cancelling an already-rejected call is a no-op on resources and waitUntil.
          scope.cancel(sub);
          return { payload: req.payload.length };
        }

        // Cancel while pending.
        scope.cancel(sub);
        return { payload: req.payload.length * 10 };
      },
    });

    const compiled = compile(compose({
      name: 'driver-cancel',
      spaces: [space],
      request: { payload: required, action: required },
      response: { payload: required },
      stages: [driver],
    }));

    // 1. Already-rejected cancel: zero waitUntil tasks and zero background errors.
    const bgRejected: Promise<unknown>[] = [];
    const errorsRejected: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const hostRej = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRejected.push(p); },
      onBackgroundError: (error, source) => { errorsRejected.push({ error, source }); },
    });
    const cRej = hostRej.run(compiled, { payload: 'abcd', action: 'rejected' }, {});
    expect(await cRej).toEqual({ payload: 4 });
    hostRej.cancel(cRej);
    hostRej.close();
    expect(bgRejected).toHaveLength(0);
    expect(errorsRejected).toHaveLength(0);

    // 2. Pending cancel followed by late panic -> routed to waitUntil and onBackgroundError with original error.
    const bgPanic: Promise<unknown>[] = [];
    const errorsPanic: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const hostPanic = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      onBackgroundError: (error, source) => { errorsPanic.push({ error, source }); },
    });
    const cPanic = hostPanic.run(compiled, { payload: 'hi', action: 'pending-panic' }, {});
    expect(await cPanic).toEqual({ payload: 20 });
    releasePending();
    hostPanic.cancel(cPanic);
    hostPanic.close();
    const settledPanic = await Promise.allSettled(bgPanic);
    expect(settledPanic).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(errorsPanic).toContainEqual({
      error: latePanic,
      source: 'cancelled-call',
    });

    // 3. Pending cancel followed by late fulfilled resource -> late resource disposed in place.
    pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const bgLate: Promise<unknown>[] = [];
    const hostLate = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgLate.push(p); },
    });
    const cLate = hostLate.run(compiled, { payload: 'xyz', action: 'pending-late-resource' }, {});
    expect(await cLate).toEqual({ payload: 30 });
    releasePending();
    hostLate.cancel(cLate);
    hostLate.close();
    const settledLate = await Promise.allSettled(bgLate);
    expect(settledLate.every(r => r.status === 'fulfilled')).toBe(true);
    expect(lateResourceDisposed).toBe(true);
  });

  it('surfaces unawaited rejection on non-cancelled calls via native unhandledRejection', async () => {
    const space = defineSpace<Record<never, never>, { ok: boolean }>();
    const boom = new Error('unawaited-native-rejection');
    const failing = defineTerminal({
      name: 'failing',
      response: { ok: required<boolean>() },
      execute: async () => { throw boom; },
    });
    const compiled = compile(compose({ name: 'failing', spaces: [space], request: {}, response: { ok: required }, stages: [failing] }));

    const observed: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      observed.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    try {
      const call = host.run(compiled, {}, {});
      // Allow microtask + macrotask turn for native unhandledRejection.
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observed).toContain(boom);
      host.cancel(call);
      host.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('panics on normal-exit leaks (N > 1, uncancelled pending/rejected/run, missing shortCircuit, host close leak)', async () => {
    const space = defineSpace<{ bug: string }, { ok: boolean }>();
    const subCompiled = compile(compose({
      name: 'sub',
      spaces: [space],
      request: { bug: required },
      response: { ok: required },
      stages: [defineTerminal({
        name: 'sub-end',
        request: { bug: required<string>() },
        response: { ok: required<boolean>() },
        execute: async req => {
          if (req.bug === 'rejected') throw new Error('sub-fail');
          if (req.bug === 'pending') await new Promise(resolve => setTimeout(resolve, 20));
          return { ok: true };
        },
      })],
    }));

    const leakyStep = defineStep({
      name: 'leaky-step',
      request: { needs: { bug: required<string>() } },
      response: { needs: { ok: required<boolean>() } },
      execute: async (req, scope) => {
        if (req.bug === 'two-continuations') {
          await scope.next(req);
          return await scope.next(req);
        }
        if (req.bug === 'no-short-circuit-decl') {
          const c = scope.next(req);
          await c;
          scope.cancel(c);
          return { ok: true } as never;
        }
        if (req.bug === 'uncancelled-run') {
          const r = scope.run(subCompiled, { bug: 'ok' }, {});
          await r;
          return await scope.next(req);
        }
        if (req.bug === 'uncancelled-pending') {
          void scope.next(req);
          return { ok: true } as never;
        }
        if (req.bug === 'uncancelled-rejected') {
          const c = scope.next(req);
          try { await c; } catch { /* intentionally left uncancelled */ }
          return { ok: true } as never;
        }
        return await scope.next(req);
      },
    });

    const end = defineTerminal({
      name: 'end',
      request: { bug: required<string>() },
      response: { ok: required<boolean>() },
      execute: async req => {
        if (req.bug === 'uncancelled-rejected') throw new Error('child-err');
        if (req.bug === 'uncancelled-pending') await new Promise(resolve => setTimeout(resolve, 5));
        return { ok: true };
      },
    });

    const compiled = compile(compose({
      name: 'leaks',
      spaces: [space],
      request: { bug: required },
      response: { ok: required },
      stages: [leakyStep, end],
    }));

    const cases: Array<[string, RegExp]> = [
      ['two-continuations', /2 uncancelled fulfilled continuations/],
      ['no-short-circuit-decl', /without a shortCircuit declaration/],
      ['uncancelled-run', /uncancelled scope\.run/],
      ['uncancelled-pending', /uncancelled pending child call/],
      ['uncancelled-rejected', /uncancelled rejected child call/],
    ];

    for (const [bug, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compiled, { bug }, {});
      await expect(call).rejects.toThrow(pattern);
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
    }

    // Uncancelled root run triggers leak panic on host.close().
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const forgotten = hostLeak.run(compiled, { bug: 'clean' }, {});
    await forgotten;
    expect(() => hostLeak.close()).toThrow(/uncancelled run/);
  });

  it('supports per-call { signal, services } overrides on next() and run() while preserving explicit cancel(call) and external listener cleanup', async () => {
    interface OverrideServices {
      readonly tag: string;
      readonly preserved: number;
    }
    const space = defineSpace<
      { mode: 'parent-abort' | 'explicit-cancel' | 'external-abort' },
      { tag: string; preserved: number; childAborted: boolean },
      OverrideServices
    >();

    let releaseLeaf!: () => void;
    let leafGate = new Promise<void>(resolve => { releaseLeaf = resolve; });
    let capturedLeafSignal: AbortSignal | null = null;

    const leaf = defineTerminal({
      name: 'override-leaf',
      services: service<OverrideServices>(),
      request: { mode: required<'parent-abort' | 'explicit-cancel' | 'external-abort'>() },
      response: { tag: required<string>(), preserved: required<number>(), childAborted: required<boolean>() },
      execute: async (_req, scope) => {
        capturedLeafSignal = scope.signal;
        await leafGate;
        return { tag: scope.services.tag, preserved: scope.services.preserved, childAborted: scope.signal.aborted };
      },
    });

    const externalController = new AbortController();
    const bridge = defineStep({
      name: 'override-bridge',
      services: {
        needs: service<Pick<OverrideServices, 'tag'>>(),
        provides: service<Pick<OverrideServices, 'tag'>>(),
      },
      request: { needs: { mode: required<'parent-abort' | 'explicit-cancel' | 'external-abort'>() } },
      response: { needs: { tag: required<string>(), preserved: required<number>(), childAborted: required<boolean>() } },
      shortCircuit: { tag: required<string>(), preserved: required<number>(), childAborted: required<boolean>() },
      execute: async (req, scope) => {
        const child = scope.next(req, {
          signal: externalController.signal,
          services: { tag: `${scope.services.tag}:derived` },
        });
        if (req.mode === 'explicit-cancel') {
          scope.cancel(child);
          expect(capturedLeafSignal!.aborted).toBe(true);
          releaseLeaf();
          return { tag: 'cancelled', preserved: 0, childAborted: true };
        }
        return await child;
      },
    });

    const compiled = compile(compose({
      name: 'call-overrides',
      spaces: [space],
      request: { mode: required },
      response: { tag: required, preserved: required, childAborted: required },
      stages: [bridge, leaf],
    }));

    // 1. Parent abort does NOT abort child launched with independent external signal,
    //    and derived services shallow-merge while preserving sibling fields.
    const parent1 = new AbortController();
    const host1 = createHostScope({ signal: parent1.signal, waitUntil: () => {} });
    const call1 = host1.run(compiled, { mode: 'parent-abort' }, { tag: 'root', preserved: 42 });
    parent1.abort(new Error('parent-left'));
    expect(capturedLeafSignal!.aborted).toBe(false);
    releaseLeaf();
    expect(await call1).toEqual({ tag: 'root:derived', preserved: 42, childAborted: false });
    host1.cancel(call1);
    host1.close();

    // 2. Explicit scope.cancel(child) still aborts the external-signal child.
    leafGate = new Promise<void>(resolve => { releaseLeaf = resolve; });
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(compiled, { mode: 'explicit-cancel' }, { tag: 'root', preserved: 42 });
    expect(await call2).toEqual({ tag: 'cancelled', preserved: 0, childAborted: true });
    host2.cancel(call2);
    host2.close();
    await host2.drainBackground();

    // 3. Aborting the external signal propagates reason into host.run(..., { signal }).
    const runExternal = new AbortController();
    const runParent = new AbortController();
    leafGate = new Promise<void>(resolve => { releaseLeaf = resolve; });
    const leafOnly = compile(compose({
      name: 'run-signal-override',
      spaces: [space],
      request: { mode: required },
      response: { tag: required, preserved: required, childAborted: required },
      stages: [leaf],
    }));
    const host3 = createHostScope({ signal: runParent.signal, waitUntil: () => {} });
    const call3 = host3.run(leafOnly, { mode: 'external-abort' }, { tag: 'direct', preserved: 7 }, { signal: runExternal.signal });
    runParent.abort(new Error('host-parent-ignored'));
    expect(capturedLeafSignal!.aborted).toBe(false);
    const extReason = new Error('external-timeout');
    runExternal.abort(extReason);
    expect(capturedLeafSignal!.aborted).toBe(true);
    expect(capturedLeafSignal!.reason).toBe(extReason);
    releaseLeaf();
    expect(await call3).toEqual({ tag: 'direct', preserved: 7, childAborted: true });
    host3.cancel(call3);
    host3.close();
  });
});
