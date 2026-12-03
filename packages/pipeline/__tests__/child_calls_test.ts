import { describe, expect, it } from 'vitest';

import {
  asEntry,
  createHostScope,
  defineFacts,
  ok,
  required,
} from '../src/index.ts';
import type { LogEntry, ManagedStream } from '../src/index.ts';
import {
  runIntoStageContract,
  runTerminalStageContract,
  runThroughStageContract,
} from '@floway-dev/test-utils';

describe('Floway child calls, failover, cancellation, leaks, and canary stage contracts', () => {
  it('discards losing failover candidates holding single and array composite streams via abort(call).discard()', async () => {
    interface PrimaryOutcome {
      readonly kind: 'stream' | 'retry';
      readonly stream: ManagedStream<string, never>;
    }
    interface SideBundle {
      readonly sideStreams: readonly ManagedStream<number, never>[];
    }

    const space = defineFacts<
      { candidates: readonly string[]; candidate: string },
      { outcome: PrimaryOutcome; bundle: SideBundle }
    >({
      response: {
        // Exercises BOTH single-handle return form (`outcome`) and array-handle return form (`bundle`).
        outcome: v => v.stream,
        bundle: v => v.sideStreams,
      },
    });

    const abortedCandidates: string[] = [];
    const drained: string[] = [];

    const failover = space.defineStage({
      name: 'failover',
      through: {
        request: { needs: { candidates: required }, provides: { candidate: required }, consumes: ['candidates'] },
        response: { needs: { outcome: required, bundle: required } },
      },
      execute: async (facts, scope) => {
        const { candidates, ...rest } = facts;
        for (let i = 0; i < candidates.length; i += 1) {
          const call = scope.next({ ...rest, candidate: candidates[i]! });
          const res = await call;
          if (res.outcome.kind === 'retry' && i + 1 < candidates.length) {
            scope.abort(call, 'retry-next').discard();
            continue;
          }
          return res;
        }
        throw new Error('unreachable');
      },
    });

    const provider = space.defineStage({
      name: 'provider',
      request: { needs: { candidate: required } },
      return: { outcome: required, bundle: required },
      execute: async (facts, scope) => {
        const primary = scope.createStream(async function* (producer) {
          try {
            yield ok(`${facts.candidate}-chunk`);
          } finally {
            if (producer.signal.aborted) abortedCandidates.push(facts.candidate);
            drained.push(`primary:${facts.candidate}`);
          }
        });
        const aux1 = scope.createStream(async function* () {
          try {
            yield ok(1);
          } finally {
            drained.push(`aux1:${facts.candidate}`);
          }
        });
        const aux2 = scope.createStream(async function* () {
          try {
            yield ok(2);
          } finally {
            drained.push(`aux2:${facts.candidate}`);
          }
        });
        return {
          outcome: {
            kind: facts.candidate === 'first' ? 'retry' : 'stream',
            stream: primary,
          },
          bundle: {
            sideStreams: [aux1, aux2],
          },
        };
      },
    });

    const entry = asEntry(space.compose({
      entry: { candidates: required },
      exit: { outcome: required, bundle: required },
      stages: [failover],
      ending: provider,
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      log: () => {},
    });

    const call = host.run(entry, { candidates: ['first', 'second'] }, { services: {} });
    const res = await call;
    const chunks: string[] = [];
    for await (const item of host.read(res.outcome.stream)) {
      if (item.ok) chunks.push(item.value);
    }
    host.abort(call).discard();
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(chunks).toEqual(['second-chunk']);
    expect(abortedCandidates).toContain('first');
    expect(drained).toEqual(expect.arrayContaining([
      'primary:first', 'aux1:first', 'aux2:first',
      'primary:second', 'aux1:second', 'aux2:second',
    ]));
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
  });

  it('supports 401 retry discarding prior call before retrying or returning in-place', async () => {
    const space = defineFacts<
      { token: string; mode: 'retry-ok' | 'refresh-429' },
      { status: number; body: string }
    >();

    const authRetry = space.defineStage({
      name: 'auth-retry',
      through: {
        request: { needs: { token: required, mode: required }, provides: { token: required } },
        response: { needs: { status: required } },
      },
      return: { status: required, body: required },
      execute: async (facts, scope) => {
        const firstCall = scope.next(facts);
        const firstRes = await firstCall;
        if (firstRes.status !== 401) return firstRes;

        if (facts.mode === 'refresh-429') {
          scope.discard(firstCall);
          return { status: 429, body: 'rate-limited' };
        }

        scope.abort(firstCall).discard();
        return await scope.next({ ...facts, token: 'refreshed' });
      },
    });

    const httpEnd = space.defineStage({
      name: 'http-end',
      request: { needs: { token: required } },
      return: { status: required, body: required },
      execute: async facts => (
        facts.token === 'expired'
          ? { status: 401, body: 'unauthorized' }
          : { status: 200, body: `ok:${facts.token}` }
      ),
    });

    const entry = asEntry(space.compose({
      entry: { token: required, mode: required },
      exit: { status: required, body: required },
      stages: [authRetry],
      ending: httpEnd,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });

    const callRetry = host.run(entry, { token: 'expired', mode: 'retry-ok' }, { services: {} });
    expect(await callRetry).toEqual({ status: 200, body: 'ok:refreshed' });
    host.abort(callRetry).discard();

    const call429 = host.run(entry, { token: 'expired', mode: 'refresh-429' }, { services: {} });
    expect(await call429).toEqual({ status: 429, body: 'rate-limited' });
    host.abort(call429).discard();

    host.close();
  });

  it('propagates parent cancellation with original reason via AbortSignal.any, releases completed I/O listeners, and makes abort(settledCall) idempotent', async () => {
    const space = defineFacts<{ mode: 'hang' | 'fast' }, { ok: boolean }>();
    let activeListeners = 0;
    let observedSignal: AbortSignal | null = null;
    let releaseFast!: () => void;
    const fastGate = new Promise<void>(resolve => { releaseFast = resolve; });

    const ioEnd = space.defineStage({
      name: 'fake-io',
      request: { needs: { mode: required } },
      return: { ok: required },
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

    const entry = asEntry(space.compose({
      entry: { mode: required },
      exit: { ok: required },
      ending: ioEnd,
    }));

    // 1. Completed child releases listeners; retained unaborted signal reflects later parent abort; abort(settledCall) is idempotent.
    const parent1 = new AbortController();
    const host1 = createHostScope({ signal: parent1.signal, waitUntil: () => {}, log: () => {} });
    const fastCall = host1.run(entry, { mode: 'fast' }, { services: {} });
    releaseFast();
    expect(await fastCall).toEqual({ ok: true });
    expect(activeListeners).toBe(0);
    expect(observedSignal!.aborted).toBe(false);

    const abortReason = new Error('client-gone');
    parent1.abort(abortReason);
    expect(observedSignal!.aborted).toBe(true);
    expect(observedSignal!.reason).toBe(abortReason);

    // Calling abort(settledCall) multiple times is idempotent.
    host1.abort(fastCall, 'first-reason');
    host1.abort(fastCall, 'second-reason').discard();
    host1.close();

    // 2. Active child receives parent abort reason directly via AbortSignal.any.
    const parent2 = new AbortController();
    const host2 = createHostScope({ signal: parent2.signal, waitUntil: () => {}, log: () => {} });
    const hangCall = host2.run(entry, { mode: 'hang' }, { services: {} });
    const cancelReason = new Error('timeout-abort');
    parent2.abort(cancelReason);
    expect(await hangCall).toEqual({ ok: false });
    expect(observedSignal!.reason).toBe(cancelReason);
    expect(activeListeners).toBe(0);
    host2.abort(hangCall).discard();
    host2.close();
  });

  it('separates per-direction same-named keys and handles plain native Promise call discard across pending, fulfilled, and already-rejected states', async () => {
    // Same key name `payload` has string type in request and number type in response.
    const space = defineFacts<{ payload: string; action: 'pending-panic' | 'pending-late-stream' | 'rejected' }, { payload: number }>();

    const latePanic = new Error('late-pending-panic', { cause: 'io-reset' });
    let releasePending!: () => void;
    let pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    let lateStreamDrained = false;

    const childSpace = defineFacts<
      { action: 'pending-panic' | 'pending-late-stream' | 'rejected' },
      { payload: number; lateStream?: ManagedStream<number, never> }
    >();

    const childEnd = childSpace.defineStage({
      name: 'child-end',
      request: { needs: { action: required } },
      return: { payload: required, lateStream: required },
      execute: async (facts, scope) => {
        if (facts.action === 'rejected') throw new Error('immediate-reject');
        await pendingGate;
        if (facts.action === 'pending-panic') throw latePanic;
        const lateStream = scope.createStream(async function* () {
          try {
            yield ok(1);
          } finally {
            lateStreamDrained = true;
          }
        });
        return { payload: 77, lateStream };
      },
    });
    const childEntry = asEntry(childSpace.compose({
      entry: { action: required },
      exit: { payload: required, lateStream: required },
      ending: childEnd,
    }));

    const driver = space.defineStage({
      name: 'driver',
      request: { needs: { payload: required, action: required } },
      return: { payload: required },
      execute: async (facts, scope) => {
        const sub = scope.run(childEntry, { action: facts.action }, { services: {} });
        expect(Object.getPrototypeOf(sub)).toBe(Promise.prototype);

        // Invalid call key panics.
        expect(() => scope.abort(Promise.resolve({}))).toThrow(/Invalid call key/);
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

    const entry = asEntry(space.compose({
      entry: { payload: required, action: required },
      exit: { payload: required },
      ending: driver,
    }));

    // 1. Already-rejected discard: zero waitUntil tasks and zero background logs.
    const bgRejected: Promise<unknown>[] = [];
    const logsRejected: LogEntry[] = [];
    const hostRej = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRejected.push(p); },
      log: l => { logsRejected.push(l); },
    });
    const cRej = hostRej.run(entry, { payload: 'abcd', action: 'rejected' }, { services: {} });
    expect(await cRej).toEqual({ payload: 4 });
    hostRej.abort(cRej).discard();
    hostRej.close();
    expect(bgRejected).toHaveLength(0);
    expect(logsRejected).toHaveLength(0);

    // 2. Pending discard followed by late panic -> routed to waitUntil and LogSink with original error.
    const bgPanic: Promise<unknown>[] = [];
    const logsPanic: LogEntry[] = [];
    const hostPanic = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      log: l => { logsPanic.push(l); },
    });
    const cPanic = hostPanic.run(entry, { payload: 'hi', action: 'pending-panic' }, { services: {} });
    expect(await cPanic).toEqual({ payload: 20 });
    releasePending();
    hostPanic.abort(cPanic).discard();
    hostPanic.close();
    const settledPanic = await Promise.allSettled(bgPanic);
    expect(settledPanic).toEqual([{ status: 'rejected', reason: latePanic }]);
    expect(logsPanic.some(l => l.error === latePanic)).toBe(true);

    // 3. Pending discard followed by late fulfilled stream -> late stream discarded in place.
    pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const bgLate: Promise<unknown>[] = [];
    const hostLate = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgLate.push(p); },
      log: () => {},
    });
    const cLate = hostLate.run(entry, { payload: 'xyz', action: 'pending-late-stream' }, { services: {} });
    expect(await cLate).toEqual({ payload: 30 });
    releasePending();
    hostLate.abort(cLate).discard();
    hostLate.close();
    const settledLate = await Promise.allSettled(bgLate);
    expect(settledLate.every(r => r.status === 'fulfilled')).toBe(true);
    expect(lateStreamDrained).toBe(true);
  });

  it('surfaces unawaited rejection on non-discarded calls via native unhandledRejection', async () => {
    const space = defineFacts<Record<never, never>, { ok: boolean }>();
    const boom = new Error('unawaited-native-rejection');
    const failing = space.defineStage({
      name: 'failing',
      return: { ok: required },
      execute: async () => { throw boom; },
    });
    const entry = asEntry(space.compose({ entry: {}, exit: { ok: required }, ending: failing }));

    const observed: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      observed.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });
    try {
      const call = host.run(entry, {}, { services: {} });
      // Do NOT await or discard `call` yet; allow microtask + macrotask turn for native unhandledRejection.
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(observed).toContain(boom);
      host.discard(call);
      host.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('panics on normal-exit leaks (N > 1, undiscarded pending/rejected/run, missing return, host close leak)', async () => {
    const space = defineFacts<{ bug: string }, { ok: boolean }>();
    const subEntry = asEntry(space.compose({
      entry: { bug: required },
      exit: { ok: required },
      ending: space.defineStage({
        name: 'sub-end',
        request: { needs: { bug: required } },
        return: { ok: required },
        execute: async facts => {
          if (facts.bug === 'rejected') throw new Error('sub-fail');
          if (facts.bug === 'pending') await new Promise(resolve => setTimeout(resolve, 20));
          return { ok: true };
        },
      }),
    }));

    const leakyThrough = space.defineStage({
      name: 'leaky-through',
      through: { request: { needs: { bug: required } }, response: { needs: { ok: required } } },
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
          const r = scope.run(subEntry, { bug: 'ok' }, { services: {} });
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
      request: { needs: { bug: required } },
      return: { ok: required },
      execute: async facts => {
        if (facts.bug === 'undiscarded-rejected') throw new Error('child-err');
        if (facts.bug === 'undiscarded-pending') await new Promise(resolve => setTimeout(resolve, 5));
        return { ok: true };
      },
    });

    const entry = asEntry(space.compose({
      entry: { bug: required },
      exit: { ok: required },
      stages: [leakyThrough],
      ending: end,
    }));

    const cases: Array<[string, RegExp]> = [
      ['two-continuations', /2 undiscarded fulfilled continuations/],
      ['no-return-decl', /without a return declaration/],
      ['undiscarded-run', /undiscarded scope\.run/],
      ['undiscarded-pending', /undiscarded pending child call/],
      ['undiscarded-rejected', /undiscarded rejected child call/],
    ];

    for (const [bug, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, log: () => {} });
      const call = host.run(entry, { bug }, { services: {} });
      await expect(call).rejects.toThrow(pattern);
      host.abort(call).discard();
      host.close();
      await Promise.allSettled(bg);
    }

    // Undiscarded root run triggers leak panic on host.close().
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });
    const forgotten = hostLeak.run(entry, { bug: 'clean' }, { services: {} });
    await forgotten;
    expect(() => hostLeak.close()).toThrow(/undiscarded run/);
  });

  it('verifies stage continuation handoffs with the @floway-dev/test-utils canary utility even when open remainder is empty', async () => {
    const space = defineFacts<{ value: number }, { answer: number }>();

    const goodStage = space.defineStage({
      name: 'good-handoff',
      through: {
        request: { needs: { value: required } },
        response: { needs: { answer: required }, provides: { answer: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        return { ...res, answer: res.answer * 2 };
      },
    });

    const buggyDroppingStage = space.defineStage({
      name: 'drops-open-set',
      through: {
        request: { needs: { value: required } },
        response: { needs: { answer: required }, provides: { answer: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        // Bug: constructs fresh object instead of spreading `res`, dropping undeclared open-set keys!
        return { answer: res.answer * 2 };
      },
    });

    const good = await runThroughStageContract({
      space,
      stage: goodStage,
      entry: { value: required },
      exit: { answer: required },
      childNeeds: { value: required },
      childReturns: { answer: required },
      facts: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    });
    expect(good.answer).toEqual({ answer: 42 });

    await expect(runThroughStageContract({
      space,
      stage: buggyDroppingStage,
      entry: { value: required },
      exit: { answer: required },
      childNeeds: { value: required },
      childReturns: { answer: required },
      facts: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    })).rejects.toThrow(/Non-consumed key "__floway_stage_contract_canary__" was dropped/);

    // Also verify runIntoStageContract and runTerminalStageContract.
    const intoStage = space.defineStage({
      name: 'into-canary',
      request: { needs: { value: required } },
      into: { branch: { response: { needs: { answer: required } } } },
      execute: async (facts, scope) => await scope.into.branch(facts),
    });
    const intoRes = await runIntoStageContract({
      space,
      stage: intoStage,
      entry: { value: required },
      exit: { answer: required },
      facts: { value: 9 },
      services: {},
      targets: {
        branch: {
          entry: { value: required },
          exit: { answer: required },
          execute: async req => ({ answer: (req.value as number) + 1 }),
        },
      },
    });
    expect(intoRes.answer).toEqual({ answer: 10 });

    const termStage = space.defineStage({
      name: 'term-canary',
      request: { needs: { value: required } },
      return: { answer: required },
      execute: async facts => ({ answer: facts.value + 5 }),
    });
    const termRes = await runTerminalStageContract({
      space,
      stage: termStage,
      entry: { value: required },
      exit: { answer: required },
      facts: { value: 10 },
      services: {},
    });
    expect(termRes.answer).toEqual({ answer: 15 });
  });
});
