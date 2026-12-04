import { describe, expect, it } from 'vitest';

import {
  asEntry,
  createHostScope,
  defineFacts,
  ok,
  required,
} from '../src/index.ts';
import type { BackgroundErrorContext, Deferred, ManagedStream } from '../src/index.ts';

describe('Floway detach, Deferred, and abnormal-exit orphan cleanup', () => {
  it('runs scope.detach in the next microtask with WorkerScope independent of cancellation, routing sync throws and async rejections to waitUntil', async () => {
    interface Services {
      readonly tag: string;
      readonly stage?: string;
    }

    const space = defineFacts<Record<never, never>, { ok: boolean }, Services>();
    const syncErr = new Error('detach-sync-throw', { cause: 'sync-cause' });
    const asyncErr = new Error('detach-async-reject', { cause: 'async-cause' });
    const events: string[] = [];
    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; context: BackgroundErrorContext }> = [];

    const stage = space.defineStage({
      name: 'detacher',
      return: { ok: required },
      execute: async (_facts, scope) => {
        let ranSynchronously = false;
        expect(bg).toHaveLength(0);
        scope.detach(worker => {
          ranSynchronously = true;
          events.push(`ok:${worker.services.tag}:${worker.services.stage}`);
          expect('signal' in worker).toBe(false);
        });
        // Registered synchronously with waitUntil before scope.detach returns, while worker runs in next microtask.
        expect(bg).toHaveLength(1);
        expect(ranSynchronously).toBe(false);

        scope.detach(() => {
          throw syncErr;
        });
        expect(bg).toHaveLength(2);

        scope.detach(async () => {
          await Promise.resolve();
          throw asyncErr;
        });
        expect(bg).toHaveLength(3);

        return { ok: true };
      },
    });

    const entry = asEntry(space.compose({ entry: {}, exit: { ok: required }, ending: stage }));

    const controller = new AbortController();
    const host = createHostScope({
      signal: controller.signal,
      waitUntil: p => { bg.push(p); },
      strict: true,
      onBackgroundError: (error, context) => { bgErrors.push({ error, context }); },
    });

    const call = host.run(entry, {}, {
      services: { tag: 'svc-1' },
      scopeServices: (svc, stageName) => ({ ...svc, stage: stageName }),
    });
    // Registered synchronously with waitUntil during execute.
    expect(await call).toEqual({ ok: true });
    // Abort request signal immediately — detached workers remain independent.
    controller.abort('request-finished');
    host.abort(call).discard();
    host.close();

    expect(bg).toHaveLength(3);
    const settled = await Promise.allSettled(bg);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: undefined });
    expect(settled[1]).toEqual({ status: 'rejected', reason: syncErr });
    expect(settled[2]).toEqual({ status: 'rejected', reason: asyncErr });
    expect(events).toEqual(['ok:svc-1:detacher']);
    expect(bgErrors.some(e => e.error === syncErr && e.context === 'detached-worker')).toBe(true);
    expect(bgErrors.some(e => e.error === asyncErr && e.context === 'detached-worker')).toBe(true);
  });

  it('supports multi-read Deferred with single frozen settlement, native unawaited read() rejection, unread panic routing once, and non-leaking omission', async () => {
    const space = defineFacts<
      { mode: 'multi-read' | 'unread-discard' | 'unread-close' | 'omitted' | 'unawaited-read' },
      { d: Deferred<{ nested: { count: number } }>; stageSeen: number }
    >();

    let factoryRuns = 0;
    const unreadPanic = new Error('unread-deferred-boom', { cause: 'deferred-cause' });
    const unawaitedPanic = new Error('unawaited-deferred-read-boom');
    let releasePending!: () => void;
    let pendingGate = new Promise<void>(resolve => { releasePending = resolve; });

    const observer = space.defineStage({
      name: 'observer',
      through: {
        request: { needs: { mode: required } },
        response: { needs: { d: required }, provides: { stageSeen: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        if (facts.mode === 'multi-read') {
          const p1 = scope.read(res.d);
          const p2 = scope.read(res.d);
          expect(Object.getPrototypeOf(p1)).toBe(Promise.prototype);
          expect(p1).not.toBe(p2);
          const [v1, v2] = await Promise.all([p1, p2]);
          expect(v1).toBe(v2);
          expect(Object.isFrozen(v1)).toBe(true);
          expect(Object.isFrozen(v1.nested)).toBe(true);
          return { ...res, stageSeen: v1.nested.count };
        }
        if (facts.mode === 'unawaited-read') {
          // Intentionally unawaited read() on a rejecting deferred triggers native unhandledRejection.
          void scope.read(res.d);
          return { ...res, stageSeen: -1 };
        }
        return { ...res, stageSeen: 0 };
      },
    });

    const creator = space.defineStage({
      name: 'creator',
      request: { needs: { mode: required } },
      return: { d: required },
      execute: async (facts, scope) => {
        if (facts.mode === 'omitted') {
          // Omitting a Deferred from returned facts must never leak; its unread panic routes once.
          scope.createDeferred(async () => {
            await pendingGate;
            throw unreadPanic;
          });
          return { d: scope.createDeferred(async () => ({ nested: { count: 1 } })) };
        }

        const d = scope.createDeferred(async () => {
          factoryRuns += 1;
          if (facts.mode === 'multi-read') return { nested: { count: 99 } };
          if (facts.mode === 'unawaited-read') throw unawaitedPanic;
          if (facts.mode === 'unread-close') throw unreadPanic;
          await pendingGate;
          throw unreadPanic;
        });

        return { d };
      },
    });

    const entry = asEntry(space.compose({
      entry: { mode: required },
      exit: { d: required, stageSeen: required },
      stages: [observer],
      ending: creator,
    }));

    // 1. Multi-read across stage + host backed by single frozen settlement.
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const call1 = host1.run(entry, { mode: 'multi-read' }, { services: {} });
    const res1 = await call1;
    const hostRead = await host1.read(res1.d!);
    expect(hostRead).toEqual({ nested: { count: 99 } });
    expect(res1.stageSeen).toBe(99);
    expect(factoryRuns).toBe(1);
    // Deferred cannot be passed to scope.discard.
    expect(() => host1.discard(res1.d as unknown as Promise<unknown>)).toThrow(/Invalid target passed to discard/);
    host1.abort(call1).discard();
    host1.close();

    // 2. Unread deferred anchored on call discard and routed ONCE even when host.close() also runs.
    const bgDiscard: Promise<unknown>[] = [];
    const errorsDiscard: unknown[] = [];
    const host2 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgDiscard.push(p); },
      strict: true,
      onBackgroundError: error => { errorsDiscard.push(error); },
    });
    const call2 = host2.run(entry, { mode: 'unread-discard' }, { services: {} });
    await call2;
    host2.abort(call2).discard();
    host2.close();
    releasePending();
    const settled2 = await Promise.allSettled(bgDiscard);
    expect(settled2).toEqual([{ status: 'rejected', reason: unreadPanic }]);
    expect(errorsDiscard.filter(e => e === unreadPanic)).toHaveLength(1);

    // 3. Omitted deferred never leaks and routes unread panic once to waitUntil.
    pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const bgOmit: Promise<unknown>[] = [];
    const host3 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgOmit.push(p); },
      strict: true,
    });
    const call3 = host3.run(entry, { mode: 'omitted' }, { services: {} });
    const res3 = await call3;
    expect(await host3.read(res3.d)).toEqual({ nested: { count: 1 } });
    host3.abort(call3).discard();
    host3.close();
    releasePending();
    const settled3 = await Promise.allSettled(bgOmit);
    expect(settled3).toEqual([{ status: 'rejected', reason: unreadPanic }]);

    // 3b. Already-rejected unread deferred routes panic once on discard/close (never twice).
    const bgAlreadyRej: Promise<unknown>[] = [];
    const errorsAlreadyRej: unknown[] = [];
    const host3b = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgAlreadyRej.push(p); },
      strict: true,
      onBackgroundError: error => { errorsAlreadyRej.push(error); },
    });
    const call3b = host3b.run(entry, { mode: 'unread-close' }, { services: {} });
    await call3b;
    await Promise.resolve();
    host3b.abort(call3b).discard();
    host3b.close();
    const settled3b = await Promise.allSettled(bgAlreadyRej);
    expect(settled3b).toEqual([{ status: 'rejected', reason: unreadPanic }]);
    expect(errorsAlreadyRej.filter(e => e === unreadPanic)).toHaveLength(1);

    // 3c. Deferred producer leaving an undiscarded child call fails with a leak panic.
    const subSpace = defineFacts<Record<never, never>, { val: number }>();
    const subEntry = asEntry(subSpace.compose({
      entry: {},
      exit: { val: required },
      ending: subSpace.defineStage({
        name: 'sub-val',
        return: { val: required },
        execute: async () => ({ val: 7 }),
      }),
    }));
    const leakDefSpace = defineFacts<Record<never, never>, { d: Deferred<number> }>();
    const leakDefEntry = asEntry(leakDefSpace.compose({
      entry: {},
      exit: { d: required },
      ending: leakDefSpace.defineStage({
        name: 'leak-def',
        return: { d: required },
        execute: async (_facts, scope) => ({
          d: scope.createDeferred(async producer => {
            const sub = producer.run(subEntry, {}, { services: {} });
            const { val } = await sub;
            // Intentionally omit producer.discard(sub) to trigger producer exit leak check.
            return val;
          }),
        }),
      }),
    }));
    const hostLeakDef = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const callLeakDef = hostLeakDef.run(leakDefEntry, {}, { services: {} });
    const { d: leakyDeferred } = await callLeakDef;
    await expect(hostLeakDef.read(leakyDeferred)).rejects.toThrow(/undiscarded child call/);
    hostLeakDef.abort(callLeakDef).discard();
    hostLeakDef.close();

    // 3d. Synchronous throw inside createDeferred factory settles the Deferred as rejected (read & unread paths).
    const syncDefBoom = new Error('sync-deferred-throw');
    const syncDefSpace = defineFacts<{ readIt: boolean }, { d: Deferred<number> }>();
    const syncDefEntry = asEntry(syncDefSpace.compose({
      entry: { readIt: required },
      exit: { d: required },
      ending: syncDefSpace.defineStage({
        name: 'sync-def-throw',
        request: { needs: { readIt: required } },
        return: { d: required },
        execute: async (_facts, scope) => ({
          d: scope.createDeferred(() => {
            throw syncDefBoom;
          }),
        }),
      }),
    }));

    const bgSyncRead: Promise<unknown>[] = [];
    const hostSyncRead = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgSyncRead.push(p); }, strict: true });
    const cSyncRead = hostSyncRead.run(syncDefEntry, { readIt: true }, { services: {} });
    const { d: syncDef } = await cSyncRead;
    await expect(hostSyncRead.read(syncDef)).rejects.toBe(syncDefBoom);
    hostSyncRead.abort(cSyncRead).discard();
    hostSyncRead.close();
    expect(bgSyncRead).toHaveLength(0);

    const bgSyncUnread: Promise<unknown>[] = [];
    const hostSyncUnread = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgSyncUnread.push(p); }, strict: true });
    const cSyncUnread = hostSyncUnread.run(syncDefEntry, { readIt: false }, { services: {} });
    await cSyncUnread;
    hostSyncUnread.abort(cSyncUnread).discard();
    hostSyncUnread.close();
    expect(await Promise.allSettled(bgSyncUnread)).toEqual([{ status: 'rejected', reason: syncDefBoom }]);

    // 3e. Deferred captured inside a returned ManagedStream rejecting BEFORE the stream reads it:
    //     rejects on stream read with ZERO premature/double background report!
    const capturedBoom = new Error('captured-deferred-boom');
    const streamDefSpace = defineFacts<Record<never, never>, { stream: ManagedStream<number, never> }>();
    const streamDefEntry = asEntry(streamDefSpace.compose({
      entry: {},
      exit: { stream: required },
      ending: streamDefSpace.defineStage({
        name: 'stream-captures-deferred',
        return: { stream: required },
        execute: async (_facts, scope) => {
          const d = scope.createDeferred(() => {
            throw capturedBoom;
          });
          const stream = scope.createStream(async function* (producer) {
            yield ok(1);
            const value = await producer.read(d);
            yield ok(value);
          });
          return { stream };
        },
      }),
    }));

    const bgCaptured: Promise<unknown>[] = [];
    const errorsCaptured: unknown[] = [];
    const hostCaptured = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgCaptured.push(p); },
      strict: true,
      onBackgroundError: error => { errorsCaptured.push(error); },
    });
    const cCaptured = hostCaptured.run(streamDefEntry, {}, { services: {} });
    const { stream: capturedStream } = await cCaptured;
    // Let microtasks run while `d` is already rejected and not yet read by the stream.
    await Promise.resolve();
    expect(bgCaptured).toHaveLength(0);
    expect(errorsCaptured).toHaveLength(0);
    const capturedCursor = hostCaptured.read(capturedStream);
    expect(await capturedCursor.next()).toEqual({ done: false, value: ok(1) });
    await expect(capturedCursor.next()).rejects.toBe(capturedBoom);
    hostCaptured.abort(cCaptured).discard();
    hostCaptured.close();
    expect(bgCaptured).toHaveLength(0);
    expect(errorsCaptured).toHaveLength(0);

    // 3f. Pending call discarded while child is about to read a rejecting deferred: ZERO double report!
    const pendingReadBoom = new Error('pending-child-reads-deferred');
    let releaseChildRead!: () => void;
    const childReadGate = new Promise<void>(resolve => { releaseChildRead = resolve; });
    const pendingDefSpace = defineFacts<Record<never, never>, { ok: boolean }>();
    const pendingDefEntry = asEntry(pendingDefSpace.compose({
      entry: {},
      exit: { ok: required },
      ending: pendingDefSpace.defineStage({
        name: 'pending-reader',
        return: { ok: required },
        execute: async (_facts, scope) => {
          const d = scope.createDeferred(() => {
            throw pendingReadBoom;
          });
          await childReadGate;
          // Child reads `d` and handles it before exiting!
          await expect(scope.read(d)).rejects.toBe(pendingReadBoom);
          return { ok: true };
        },
      }),
    }));

    const bgPendingRead: Promise<unknown>[] = [];
    const errorsPendingRead: unknown[] = [];
    const hostPendingRead = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPendingRead.push(p); },
      strict: true,
      onBackgroundError: error => { errorsPendingRead.push(error); },
    });
    const cPendingRead = hostPendingRead.run(pendingDefEntry, {}, { services: {} });
    // Discard while child is still pending (before child calls scope.read(d)).
    hostPendingRead.discard(cPendingRead);
    releaseChildRead();
    hostPendingRead.close();
    const settledPendingRead = await Promise.allSettled(bgPendingRead);
    expect(settledPendingRead.every(r => r.status === 'fulfilled')).toBe(true);
    expect(errorsPendingRead).toHaveLength(0);

    // 3g. Root exit validation failure anchors subtreeDeferreds unconditionally.
    const exitFailDefBoom = new Error('root-exit-fail-deferred');
    const exitFailSpace = defineFacts<Record<never, never>, { ok: boolean }>();
    const exitFailEntry = asEntry(exitFailSpace.compose({
      entry: {},
      exit: { ok: required },
      ending: exitFailSpace.defineStage({
        name: 'returns-bad-exit',
        return: { ok: required },
        execute: async (_facts, scope) => {
          scope.createDeferred(() => {
            throw exitFailDefBoom;
          });
          return { ok: true, bogusExtra: 1 } as unknown as { ok: boolean };
        },
      }),
    }));

    const bgExitFail: Promise<unknown>[] = [];
    const hostExitFail = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgExitFail.push(p); },
      strict: true,
    });
    const cExitFail = hostExitFail.run(exitFailEntry, {}, { services: {} });
    await expect(cExitFail).rejects.toThrow(/Undeclared key "bogusExtra"/);
    hostExitFail.abort(cExitFail).discard();
    hostExitFail.close();
    expect(await Promise.allSettled(bgExitFail)).toEqual([{ status: 'rejected', reason: exitFailDefBoom }]);

    // 4. Unawaited read() rejection triggers native unhandledRejection and is NOT routed as unread on host.close().
    const observedUnhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { observedUnhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const bgRead: Promise<unknown>[] = [];
    const host4 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRead.push(p); },
      strict: true,
    });
    try {
      const call4 = host4.run(entry, { mode: 'unawaited-read' }, { services: {} });
      await call4;
      await new Promise(resolve => setTimeout(resolve, 10));
      host4.abort(call4).discard();
      host4.close();
      expect(observedUnhandled).toContain(unawaitedPanic);
      expect(bgRead).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cleans up unopened stream, untransferred wrapped stream, pending child call, and unread deferred when a stage throws', async () => {
    const space = defineFacts<Record<never, never>, { ok: boolean }>();

    const stageBoom = new Error('stage-threw-mid-flight');
    const unopenedStreamPanic = new Error('orphan-unopened-stream-panic');
    const pendingCallPanic = new Error('orphan-pending-call-panic');
    const unreadDeferredPanic = new Error('orphan-deferred-panic');

    let wrappedSourceCleaned = false;
    let wrappedOuterCleaned = false;
    let releaseOrphans!: () => void;
    const orphanGate = new Promise<void>(resolve => { releaseOrphans = resolve; });

    const throwingStage = space.defineStage({
      name: 'throwing-stage',
      through: {},
      execute: async (facts, scope) => {
        // 1. Unopened stream that panics when drained.
        scope.createStream(async function* () {
          await orphanGate;
          throw unopenedStreamPanic;
        });

        // 2. Untransferred wrapped stream wrapping a source stream.
        const inner = scope.createStream(async function* () {
          try {
            yield ok('x');
          } finally {
            wrappedSourceCleaned = true;
          }
        });
        scope.wrapStream(inner, async function* (cursor) {
          try {
            for await (const item of cursor) yield item;
          } finally {
            wrappedOuterCleaned = true;
          }
        });

        // 3. Pending child call that later panics.
        void scope.next(facts);

        // 4. Unread deferred that later panics.
        scope.createDeferred(async () => {
          await orphanGate;
          throw unreadDeferredPanic;
        });

        throw stageBoom;
      },
    });

    const slowChild = space.defineStage({
      name: 'slow-child',
      return: { ok: required },
      execute: async () => {
        await orphanGate;
        throw pendingCallPanic;
      },
    });

    const entry = asEntry(space.compose({
      entry: {},
      exit: { ok: required },
      stages: [throwingStage],
      ending: slowChild,
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      strict: true,
      onBackgroundError: error => { bgErrors.push(error); },
    });

    const call = host.run(entry, {}, { services: {} });
    await expect(call).rejects.toBe(stageBoom);
    host.abort(call).discard();
    host.close();

    releaseOrphans();
    const settled = await Promise.allSettled(bg);
    const rejectedReasons = settled
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason);

    expect(wrappedSourceCleaned).toBe(true);
    expect(wrappedOuterCleaned).toBe(true);
    expect(rejectedReasons).toEqual(expect.arrayContaining([
      unopenedStreamPanic,
      pendingCallPanic,
      unreadDeferredPanic,
    ]));
    expect(bgErrors).toContain(unopenedStreamPanic);
    expect(bgErrors).toContain(pendingCallPanic);
    expect(bgErrors).toContain(unreadDeferredPanic);
  });

  it('transfers Deferred custody cleanly across scope.run discard and stream EOF without double-reporting, supports nested Deferreds in TEST_MODE, closes sync createDeferred scopes immediately, and guards detach when waitUntil throws', async () => {
    const runBoom = new Error('sub-run-deferred-boom');
    const streamBoom = new Error('stream-yielded-deferred-boom');
    const lateDrainBoom = new Error('late-drain-deferred-boom');

    // 1. Sub-pipeline created via scope.run returns a rejected Deferred; caller discards sub-run before reading or skipping.
    const subDefSpace = defineFacts<Record<never, never>, { d: Deferred<number> }>();
    const subDefEntry = asEntry(subDefSpace.compose({
      entry: {},
      exit: { d: required },
      ending: subDefSpace.defineStage({
        name: 'sub-def-creator',
        return: { d: required },
        execute: async (_facts, scope) => ({
          d: scope.createDeferred(() => { throw runBoom; }),
        }),
      }),
    }));

    const parentSpace = defineFacts<{ readDeferred: boolean }, { caught: boolean }>();
    const parentEntry = asEntry(parentSpace.compose({
      entry: { readDeferred: required },
      exit: { caught: required },
      ending: parentSpace.defineStage({
        name: 'parent-run-consumer',
        request: { needs: { readDeferred: required } },
        return: { caught: required },
        execute: async (facts, scope) => {
          const sub = scope.run(subDefEntry, {}, { services: {} });
          const { d } = await sub;
          scope.abort(sub).discard();
          if (facts.readDeferred) {
            await expect(scope.read(d)).rejects.toBe(runBoom);
            return { caught: true };
          }
          return { caught: false };
        },
      }),
    }));

    // 1a. Caller reads the Deferred after discarding scope.run -> ZERO background report.
    const bgRead: Promise<unknown>[] = [];
    const errorsRead: unknown[] = [];
    const hostRead = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRead.push(p); },
      strict: true,
      onBackgroundError: error => { errorsRead.push(error); },
    });
    const cRead = hostRead.run(parentEntry, { readDeferred: true }, { services: {} });
    expect(await cRead).toEqual({ caught: true });
    hostRead.abort(cRead).discard();
    hostRead.close();
    expect(bgRead).toHaveLength(0);
    expect(errorsRead).toHaveLength(0);

    // 1b. Caller ignores the Deferred -> outer call discard anchors and reports ONCE.
    const bgUnread: Promise<unknown>[] = [];
    const errorsUnread: unknown[] = [];
    const hostUnread = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgUnread.push(p); },
      strict: true,
      onBackgroundError: error => { errorsUnread.push(error); },
    });
    const cUnread = hostUnread.run(parentEntry, { readDeferred: false }, { services: {} });
    expect(await cUnread).toEqual({ caught: false });
    hostUnread.abort(cUnread).discard();
    hostUnread.close();
    expect(await Promise.allSettled(bgUnread)).toEqual([{ status: 'rejected', reason: runBoom }]);
    expect(errorsUnread.filter(e => e === runBoom)).toHaveLength(1);

    // 2. Stream producer yields a Deferred (which rejects) and hits EOF BEFORE consumer reads it -> ZERO premature/double report.
    //    Also tests nested Deferred inside Deferred resolved value in TEST_MODE and synchronous createDeferred scope closure.
    const nestedSpace = defineFacts<Record<never, never>, {
      stream: ManagedStream<{ d: Deferred<number> }, never>;
      outerDef: Deferred<{ inner: Deferred<string> }>;
      lateStream: ManagedStream<number, never>;
    }>();
    const nestedEntry = asEntry(nestedSpace.compose({
      entry: {},
      exit: { stream: required, outerDef: required, lateStream: required },
      ending: nestedSpace.defineStage({
        name: 'nested-and-sync-checks',
        return: { stream: required, outerDef: required, lateStream: required },
        execute: async (_facts, scope) => {
          let capturedSyncProducer: typeof scope | null = null;
          const syncDef = scope.createDeferred(producer => {
            capturedSyncProducer = producer;
            return 'sync-value';
          });
          // Producer scope of a synchronous createDeferred must be closed immediately before createDeferred returns.
          expect(() => capturedSyncProducer!.createDeferred(() => 1)).toThrow(/exited or closed scope/);

          const outerDef = scope.createDeferred(async () => ({ inner: syncDef }));

          const stream = scope.createStream(async function* (producer) {
            const d = producer.createDeferred(() => { throw streamBoom; });
            yield ok({ d });
          });

          const lateStream = scope.createStream(async function* (producer) {
            try {
              yield ok(1);
            } finally {
              producer.createDeferred(() => { throw lateDrainBoom; });
            }
          });

          return { stream, outerDef, lateStream };
        },
      }),
    }));

    const bgNested: Promise<unknown>[] = [];
    const errorsNested: unknown[] = [];
    const hostNested = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgNested.push(p); },
      strict: true,
      onBackgroundError: error => { errorsNested.push(error); },
    });
    const cNested = hostNested.run(nestedEntry, {}, { services: {} });
    const nestedRes = await cNested;

    // Nested Deferred inside Deferred resolves cleanly in strict mode.
    const outerVal = await hostNested.read(nestedRes.outerDef);
    expect(await hostNested.read(outerVal.inner)).toBe('sync-value');

    // Drain stream completely to EOF BEFORE reading the yielded rejected Deferred.
    const streamCursor = hostNested.read(nestedRes.stream);
    const firstStep = await streamCursor.next();
    expect(firstStep.done).toBe(false);
    expect(await streamCursor.next()).toEqual({ done: true, value: undefined });
    expect(bgNested).toHaveLength(0);
    if (!firstStep.done && firstStep.value.ok) {
      await expect(hostNested.read(firstStep.value.value.d)).rejects.toBe(streamBoom);
    }

    // Discard call (triggers background drain of lateStream whose finally creates an unread rejected Deferred).
    hostNested.abort(cNested).discard();
    hostNested.close();
    const settledNested: PromiseSettledResult<unknown>[] = [];
    while (settledNested.length < bgNested.length) {
      const batch = bgNested.slice(settledNested.length);
      settledNested.push(...await Promise.allSettled(batch));
    }
    const rejectedNested = settledNested
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason);
    expect(rejectedNested).toEqual([lateDrainBoom]);
    expect(errorsNested.filter(e => e === streamBoom)).toHaveLength(0);
    expect(errorsNested.filter(e => e === lateDrainBoom)).toHaveLength(1);

    // 3. When waitUntil throws synchronously, scope.detach must NOT execute the worker callback in a microtask.
    let detachedRanAfterThrow = false;
    const detachThrowSpace = defineFacts<Record<never, never>, { ok: boolean }>();
    const detachThrowEntry = asEntry(detachThrowSpace.compose({
      entry: {},
      exit: { ok: required },
      ending: detachThrowSpace.defineStage({
        name: 'detach-waituntil-throws',
        return: { ok: required },
        execute: async (_facts, scope) => {
          expect(() => scope.detach(() => { detachedRanAfterThrow = true; })).toThrow('waitUntil-closed');
          return { ok: true };
        },
      }),
    }));
    const hostThrow = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => { throw new Error('waitUntil-closed'); },
      strict: true,
    });
    const cThrow = hostThrow.run(detachThrowEntry, {}, { services: {} });
    expect(await cThrow).toEqual({ ok: true });
    hostThrow.abort(cThrow).discard();
    hostThrow.close();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(detachedRanAfterThrow).toBe(false);
  });
});
