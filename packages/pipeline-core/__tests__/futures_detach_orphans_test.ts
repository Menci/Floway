import { describe, expect, it } from 'vitest';

import {
  compile,
  createHostScope,
  defineSpace,
  isFuture,
  required,
} from '../src/index.ts';
import type { BackgroundErrorSource, Future, Resource } from '../src/index.ts';

describe('Floway detach, Future, and abnormal-exit orphan cleanup', () => {
  it('runs scope.detach in the next microtask with derived services independent of cancellation, routing sync throws and async rejections to waitUntil', async () => {
    interface Services {
      readonly tag: string;
      readonly stage?: string;
    }

    const space = defineSpace<Record<never, never>, { ok: boolean }, Services>();
    const syncErr = new Error('detach-sync-throw', { cause: 'sync-cause' });
    const asyncErr = new Error('detach-async-reject', { cause: 'async-cause' });
    const events: string[] = [];
    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];

    const stage = space.defineStage({
      name: 'detacher',
      returns: { ok: required },
      execute: async (_facts, scope) => {
        let ranSynchronously = false;
        expect(bg).toHaveLength(0);
        scope.detach(services => {
          ranSynchronously = true;
          events.push(`ok:${services.tag}:${services.stage}`);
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

    const compiled = compile(space.compose('detach-demo', { entry: {}, exit: { ok: required }, tail: stage }));

    const controller = new AbortController();
    const host = createHostScope({
      signal: controller.signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, {
      services: { tag: 'svc-1' },
      deriveServices: (svc, stageName) => ({ ...svc, stage: stageName }),
    });
    expect(await call).toEqual({ ok: true });
    // Abort request signal immediately — detached workers remain independent.
    controller.abort('request-finished');
    host.cancel(call);
    host.close();

    expect(bg).toHaveLength(3);
    const settled = await Promise.allSettled(bg);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: undefined });
    expect(settled[1]).toEqual({ status: 'rejected', reason: syncErr });
    expect(settled[2]).toEqual({ status: 'rejected', reason: asyncErr });
    expect(events).toEqual(['ok:svc-1:detacher']);
    expect(bgErrors.some(e => e.error === syncErr && e.source === 'detached-worker')).toBe(true);
    expect(bgErrors.some(e => e.error === asyncErr && e.source === 'detached-worker')).toBe(true);
  });

  it('supports multi-read Future from factory or Promise with single frozen settlement, native unawaited read() rejection, unread panic routing once, and non-leaking omission', async () => {
    const space = defineSpace<
      { mode: 'multi-read' | 'direct-promise' | 'unread-discard' | 'unread-close' | 'omitted' | 'unawaited-read' },
      { future: Future<{ nested: { count: number } }>; stageSeen: number }
    >();

    let factoryRuns = 0;
    const unreadPanic = new Error('unread-future-boom', { cause: 'future-cause' });
    const unawaitedPanic = new Error('unawaited-future-read-boom');
    let releasePending!: () => void;
    let pendingGate = new Promise<void>(resolve => { releasePending = resolve; });

    const observer = space.defineStage({
      name: 'observer',
      needs: { mode: required },
      through: {
        response: { needs: { future: required }, provides: { stageSeen: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        if (facts.mode === 'multi-read' || facts.mode === 'direct-promise') {
          expect(isFuture(res.future)).toBe(true);
          expect(isFuture({})).toBe(false);
          const p1 = res.future.read();
          const p2 = res.future.read();
          expect(Object.getPrototypeOf(p1)).toBe(Promise.prototype);
          expect(p1).not.toBe(p2);
          const [v1, v2] = await Promise.all([p1, p2]);
          expect(v1).toBe(v2);
          expect(Object.isFrozen(v1)).toBe(true);
          expect(Object.isFrozen(v1.nested)).toBe(true);
          return { ...res, stageSeen: v1.nested.count };
        }
        if (facts.mode === 'unawaited-read') {
          // Intentionally unawaited read() on a rejecting future triggers native unhandledRejection.
          void res.future.read();
          return { ...res, stageSeen: -1 };
        }
        return { ...res, stageSeen: 0 };
      },
    });

    const creator = space.defineStage({
      name: 'creator',
      needs: { mode: required },
      returns: { future: required },
      execute: async (facts, scope) => {
        if (facts.mode === 'direct-promise') {
          return { future: scope.createFuture(Promise.resolve({ nested: { count: 42 } })) };
        }
        if (facts.mode === 'omitted') {
          // Omitting a Future from returned facts never leaks; its unread panic routes once.
          scope.createFuture(async () => {
            await pendingGate;
            throw unreadPanic;
          });
          return { future: scope.createFuture(async () => ({ nested: { count: 1 } })) };
        }

        const future = scope.createFuture(async () => {
          factoryRuns += 1;
          if (facts.mode === 'multi-read') return { nested: { count: 99 } };
          if (facts.mode === 'unawaited-read') throw unawaitedPanic;
          if (facts.mode === 'unread-close') throw unreadPanic;
          await pendingGate;
          throw unreadPanic;
        });

        return { future };
      },
    });

    const compiled = compile(space.compose('future-lifecycle', {
      entry: { mode: required },
      exit: { future: required, stageSeen: required },
      stages: [observer],
      tail: creator,
    }));

    // 1. Multi-read across stage + host backed by single frozen settlement, plus direct Promise source.
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call1 = host1.run(compiled, { mode: 'multi-read' }, { services: {} });
    const res1 = await call1;
    const hostRead = await res1.future.read();
    expect(hostRead).toEqual({ nested: { count: 99 } });
    expect(res1.stageSeen).toBe(99);
    expect(factoryRuns).toBe(1);
    // Future cannot be passed to scope.discard.
    expect(() => host1.discard(res1.future as unknown as Promise<unknown>)).toThrow(/Invalid target passed to discard/);
    host1.cancel(call1);

    const callDirect = host1.run(compiled, { mode: 'direct-promise' }, { services: {} });
    const resDirect = await callDirect;
    expect(await resDirect.future.read()).toEqual({ nested: { count: 42 } });
    expect(resDirect.stageSeen).toBe(42);
    host1.cancel(callDirect);
    host1.close();

    // 2. Unread future anchored on call discard and routed ONCE even when host.close() also runs.
    const bgDiscard: Promise<unknown>[] = [];
    const errorsDiscard: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host2 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgDiscard.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { errorsDiscard.push({ error, source }); },
    });
    const call2 = host2.run(compiled, { mode: 'unread-discard' }, { services: {} });
    await call2;
    host2.cancel(call2);
    host2.close();
    releasePending();
    const settled2 = await Promise.allSettled(bgDiscard);
    expect(settled2).toEqual([{ status: 'rejected', reason: unreadPanic }]);
    expect(errorsDiscard.filter(e => e.error === unreadPanic && e.source === 'unread-future')).toHaveLength(1);

    // 3. Omitted future never leaks and routes unread panic once to waitUntil.
    pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const bgOmit: Promise<unknown>[] = [];
    const host3 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgOmit.push(p); },
      assertions: true,
    });
    const call3 = host3.run(compiled, { mode: 'omitted' }, { services: {} });
    const res3 = await call3;
    expect(await res3.future.read()).toEqual({ nested: { count: 1 } });
    host3.cancel(call3);
    host3.close();
    releasePending();
    const settled3 = await Promise.allSettled(bgOmit);
    expect(settled3).toEqual([{ status: 'rejected', reason: unreadPanic }]);

    // 3b. Already-rejected unread future routes panic once on discard/close (never twice).
    const bgAlreadyRej: Promise<unknown>[] = [];
    const errorsAlreadyRej: unknown[] = [];
    const host3b = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgAlreadyRej.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsAlreadyRej.push(error); },
    });
    const call3b = host3b.run(compiled, { mode: 'unread-close' }, { services: {} });
    await call3b;
    await Promise.resolve();
    host3b.cancel(call3b);
    host3b.close();
    const settled3b = await Promise.allSettled(bgAlreadyRej);
    expect(settled3b).toEqual([{ status: 'rejected', reason: unreadPanic }]);
    expect(errorsAlreadyRej.filter(e => e === unreadPanic)).toHaveLength(1);

    // 3c. Synchronous throw inside createFuture factory settles the Future as rejected (read & unread paths).
    const syncFutureBoom = new Error('sync-future-throw');
    const syncFutureSpace = defineSpace<{ readIt: boolean }, { future: Future<number> }>();
    const syncFutureCompiled = compile(syncFutureSpace.compose('sync-future-throw', {
      entry: { readIt: required },
      exit: { future: required },
      tail: syncFutureSpace.defineStage({
        name: 'sync-future-throw',
        needs: { readIt: required },
        returns: { future: required },
        execute: async (_facts, scope) => ({
          future: scope.createFuture(() => {
            throw syncFutureBoom;
          }),
        }),
      }),
    }));

    const bgSyncRead: Promise<unknown>[] = [];
    const hostSyncRead = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgSyncRead.push(p); }, assertions: true });
    const cSyncRead = hostSyncRead.run(syncFutureCompiled, { readIt: true }, { services: {} });
    const { future: syncFut } = await cSyncRead;
    await expect(syncFut.read()).rejects.toBe(syncFutureBoom);
    hostSyncRead.cancel(cSyncRead);
    hostSyncRead.close();
    expect(bgSyncRead).toHaveLength(0);

    const bgSyncUnread: Promise<unknown>[] = [];
    const hostSyncUnread = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgSyncUnread.push(p); }, assertions: true });
    const cSyncUnread = hostSyncUnread.run(syncFutureCompiled, { readIt: false }, { services: {} });
    await cSyncUnread;
    hostSyncUnread.cancel(cSyncUnread);
    hostSyncUnread.close();
    expect(await Promise.allSettled(bgSyncUnread)).toEqual([{ status: 'rejected', reason: syncFutureBoom }]);

    // 3d. Future captured inside a returned Resource rejecting BEFORE the resource reads it:
    //     rejects on resource read with ZERO premature/double background report!
    const capturedBoom = new Error('captured-future-boom');
    const resourceFutureSpace = defineSpace<Record<never, never>, { resource: Resource<{ readFuture: () => Promise<number> }> }>();
    const resourceFutureCompiled = compile(resourceFutureSpace.compose('resource-captures-future', {
      entry: {},
      exit: { resource: required },
      tail: resourceFutureSpace.defineStage({
        name: 'resource-captures-future',
        returns: { resource: required },
        execute: async (_facts, scope) => {
          const future = scope.createFuture(() => {
            throw capturedBoom;
          });
          const resource = scope.createResource({
            setup: ({ control }) => ({
              open: () => ({
                readFuture: async () => {
                  try {
                    const value = await future.read();
                    control.finish();
                    return value;
                  } catch (error) {
                    control.fail();
                    throw error;
                  }
                },
              }),
              dispose: () => {},
            }),
          });
          return { resource };
        },
      }),
    }));

    const bgCaptured: Promise<unknown>[] = [];
    const errorsCaptured: unknown[] = [];
    const hostCaptured = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgCaptured.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsCaptured.push(error); },
    });
    const cCaptured = hostCaptured.run(resourceFutureCompiled, {}, { services: {} });
    const { resource: capturedResource } = await cCaptured;
    // Let microtasks run while `future` is already rejected and not yet read by the resource.
    await Promise.resolve();
    expect(bgCaptured).toHaveLength(0);
    expect(errorsCaptured).toHaveLength(0);
    const capturedHandle = hostCaptured.open(capturedResource);
    await expect(capturedHandle.readFuture()).rejects.toBe(capturedBoom);
    hostCaptured.cancel(cCaptured);
    hostCaptured.close();
    expect(bgCaptured).toHaveLength(0);
    expect(errorsCaptured).toHaveLength(0);

    // 3e. Pending call discarded while child is about to read a rejecting future: ZERO double report!
    const pendingReadBoom = new Error('pending-child-reads-future');
    let releaseChildRead!: () => void;
    const childReadGate = new Promise<void>(resolve => { releaseChildRead = resolve; });
    const pendingFutureSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const pendingFutureCompiled = compile(pendingFutureSpace.compose('pending-reader', {
      entry: {},
      exit: { ok: required },
      tail: pendingFutureSpace.defineStage({
        name: 'pending-reader',
        returns: { ok: required },
        execute: async (_facts, scope) => {
          const future = scope.createFuture(() => {
            throw pendingReadBoom;
          });
          await childReadGate;
          // Child reads `future` and handles it before exiting!
          await expect(future.read()).rejects.toBe(pendingReadBoom);
          return { ok: true };
        },
      }),
    }));

    const bgPendingRead: Promise<unknown>[] = [];
    const errorsPendingRead: unknown[] = [];
    const hostPendingRead = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPendingRead.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsPendingRead.push(error); },
    });
    const cPendingRead = hostPendingRead.run(pendingFutureCompiled, {}, { services: {} });
    // Discard while child is still pending (before child calls future.read()).
    hostPendingRead.discard(cPendingRead);
    releaseChildRead();
    hostPendingRead.close();
    const settledPendingRead = await Promise.allSettled(bgPendingRead);
    expect(settledPendingRead.every(r => r.status === 'fulfilled')).toBe(true);
    expect(errorsPendingRead).toHaveLength(0);

    // 3f. Root exit validation failure anchors subtree futures unconditionally.
    const exitFailFutureBoom = new Error('root-exit-fail-future');
    const exitFailSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const exitFailCompiled = compile(exitFailSpace.compose('exit-fail-future', {
      entry: {},
      exit: { ok: required },
      tail: exitFailSpace.defineStage({
        name: 'returns-bad-exit',
        returns: { ok: required },
        execute: async (_facts, scope) => {
          scope.createFuture(() => {
            throw exitFailFutureBoom;
          });
          return { ok: true, bogusExtra: 1 } as unknown as { ok: boolean };
        },
      }),
    }));

    const bgExitFail: Promise<unknown>[] = [];
    const hostExitFail = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgExitFail.push(p); },
      assertions: true,
    });
    const cExitFail = hostExitFail.run(exitFailCompiled, {}, { services: {} });
    await expect(cExitFail).rejects.toThrow(/Undeclared key "bogusExtra"/);
    hostExitFail.cancel(cExitFail);
    hostExitFail.close();
    expect(await Promise.allSettled(bgExitFail)).toEqual([{ status: 'rejected', reason: exitFailFutureBoom }]);

    // 4. Unawaited read() rejection triggers native unhandledRejection and is NOT routed as unread on host.close().
    const observedUnhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { observedUnhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const bgRead: Promise<unknown>[] = [];
    const host4 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRead.push(p); },
      assertions: true,
    });
    try {
      const call4 = host4.run(compiled, { mode: 'unawaited-read' }, { services: {} });
      await call4;
      await new Promise(resolve => setTimeout(resolve, 10));
      host4.cancel(call4);
      host4.close();
      expect(observedUnhandled).toContain(unawaitedPanic);
      expect(bgRead).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('cleans up unopened resource, moved wrapped resource, pending child call, and unread future when a stage throws', async () => {
    const space = defineSpace<Record<never, never>, { ok: boolean }>();

    const stageBoom = new Error('stage-threw-mid-flight');
    const unopenedResourcePanic = new Error('orphan-unopened-resource-panic');
    const pendingCallPanic = new Error('orphan-pending-call-panic');
    const unreadFuturePanic = new Error('orphan-future-panic');

    let wrappedSourceCleaned = false;
    let wrappedOuterCleaned = false;
    let releaseOrphans!: () => void;
    const orphanGate = new Promise<void>(resolve => { releaseOrphans = resolve; });

    const throwingStage = space.defineStage({
      name: 'throwing-stage',
      through: {},
      execute: async (facts, scope) => {
        // 1. Unopened resource that panics when disposed.
        scope.createResource({
          setup: () => ({
            open: () => {},
            dispose: async () => {
              await orphanGate;
              throw unopenedResourcePanic;
            },
          }),
        });

        // 2. Untransferred outer resource wrapping a moved inner resource.
        const inner = scope.createResource({
          setup: () => ({
            open: () => 'x',
            dispose: () => { wrappedSourceCleaned = true; },
          }),
        });
        scope.createResource({
          move: [inner],
          setup: ({ scope: childScope }) => ({
            open: () => childScope.open(inner),
            dispose: () => {
              childScope.discard(inner);
              wrappedOuterCleaned = true;
            },
          }),
        });

        // 3. Pending child call that later panics.
        void scope.next(facts);

        // 4. Unread future that later panics.
        scope.createFuture(async () => {
          await orphanGate;
          throw unreadFuturePanic;
        });

        throw stageBoom;
      },
    });

    const slowChild = space.defineStage({
      name: 'slow-child',
      returns: { ok: required },
      execute: async () => {
        await orphanGate;
        throw pendingCallPanic;
      },
    });

    const compiled = compile(space.compose('orphan-cleanup', {
      entry: {},
      exit: { ok: required },
      stages: [throwingStage],
      tail: slowChild,
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: error => { bgErrors.push(error); },
    });

    const call = host.run(compiled, {}, { services: {} });
    await expect(call).rejects.toBe(stageBoom);
    host.cancel(call);
    host.close();

    releaseOrphans();
    const settled = await Promise.allSettled(bg);
    const rejectedReasons = settled
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason);

    expect(wrappedSourceCleaned).toBe(true);
    expect(wrappedOuterCleaned).toBe(true);
    expect(rejectedReasons).toEqual(expect.arrayContaining([
      unopenedResourcePanic,
      pendingCallPanic,
      unreadFuturePanic,
    ]));
    expect(bgErrors).toContain(unopenedResourcePanic);
    expect(bgErrors).toContain(pendingCallPanic);
    expect(bgErrors).toContain(unreadFuturePanic);
  });

  it('transfers Future tracking cleanly across scope.run discard and resource finish without double-reporting, supports nested Futures in assertions mode, and guards detach when waitUntil throws', async () => {
    const runBoom = new Error('sub-run-future-boom');
    const resourceBoom = new Error('resource-yielded-future-boom');
    const lateDisposeBoom = new Error('late-dispose-future-boom');

    // 1. Sub-pipeline created via scope.run returns a rejected Future; caller discards sub-run before reading or skipping.
    const subFutureSpace = defineSpace<Record<never, never>, { future: Future<number> }>();
    const subFutureCompiled = compile(subFutureSpace.compose('sub-future', {
      entry: {},
      exit: { future: required },
      tail: subFutureSpace.defineStage({
        name: 'sub-future-creator',
        returns: { future: required },
        execute: async (_facts, scope) => ({
          future: scope.createFuture(() => { throw runBoom; }),
        }),
      }),
    }));

    const parentSpace = defineSpace<{ readFuture: boolean }, { caught: boolean }>();
    const parentCompiled = compile(parentSpace.compose('parent-run-consumer', {
      entry: { readFuture: required },
      exit: { caught: required },
      tail: parentSpace.defineStage({
        name: 'parent-run-consumer',
        needs: { readFuture: required },
        returns: { caught: required },
        execute: async (facts, scope) => {
          const sub = scope.run(subFutureCompiled, {}, { services: {} });
          const { future } = await sub;
          scope.cancel(sub);
          if (facts.readFuture) {
            await expect(future.read()).rejects.toBe(runBoom);
            return { caught: true };
          }
          return { caught: false };
        },
      }),
    }));

    // 1a. Caller reads the Future after discarding scope.run -> ZERO background report.
    const bgRead: Promise<unknown>[] = [];
    const errorsRead: unknown[] = [];
    const hostRead = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgRead.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsRead.push(error); },
    });
    const cRead = hostRead.run(parentCompiled, { readFuture: true }, { services: {} });
    expect(await cRead).toEqual({ caught: true });
    hostRead.cancel(cRead);
    hostRead.close();
    expect(bgRead).toHaveLength(0);
    expect(errorsRead).toHaveLength(0);

    // 1b. Caller ignores the Future -> outer call discard anchors and reports ONCE.
    const bgUnread: Promise<unknown>[] = [];
    const errorsUnread: unknown[] = [];
    const hostUnread = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgUnread.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsUnread.push(error); },
    });
    const cUnread = hostUnread.run(parentCompiled, { readFuture: false }, { services: {} });
    expect(await cUnread).toEqual({ caught: false });
    hostUnread.cancel(cUnread);
    hostUnread.close();
    expect(await Promise.allSettled(bgUnread)).toEqual([{ status: 'rejected', reason: runBoom }]);
    expect(errorsUnread.filter(e => e === runBoom)).toHaveLength(1);

    // 2. Resource child scope yields a Future (which rejects) and finishes BEFORE consumer reads it -> ZERO premature/double report.
    //    Also tests nested Future inside Future resolved value in assertions mode.
    const nestedSpace = defineSpace<Record<never, never>, {
      resource: Resource<{ take: () => { future: Future<number> } }>;
      outerFuture: Future<{ inner: Future<string> }>;
      lateResource: Resource<number>;
    }>();
    const nestedCompiled = compile(nestedSpace.compose('nested-futures', {
      entry: {},
      exit: { resource: required, outerFuture: required, lateResource: required },
      tail: nestedSpace.defineStage({
        name: 'nested-checks',
        returns: { resource: required, outerFuture: required, lateResource: required },
        execute: async (_facts, scope) => {
          const syncFut = scope.createFuture(() => 'sync-value');
          const outerFuture = scope.createFuture(async () => ({ inner: syncFut }));

          const resource = scope.createResource({
            setup: ({ scope: childScope, control }) => ({
              open: () => ({
                take: () => {
                  const future = childScope.createFuture(() => { throw resourceBoom; });
                  control.finish();
                  return { future };
                },
              }),
              dispose: () => {},
            }),
          });

          const lateResource = scope.createResource({
            setup: ({ scope: childScope }) => ({
              open: () => 1,
              dispose: async () => {
                await Promise.resolve();
                childScope.createFuture(() => { throw lateDisposeBoom; });
              },
            }),
          });

          return { resource, outerFuture, lateResource };
        },
      }),
    }));

    const bgNested: Promise<unknown>[] = [];
    const errorsNested: unknown[] = [];
    const hostNested = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgNested.push(p); },
      assertions: true,
      onBackgroundError: error => { errorsNested.push(error); },
    });
    const cNested = hostNested.run(nestedCompiled, {}, { services: {} });
    const nestedRes = await cNested;

    // Nested Future inside Future resolves cleanly in assertions mode.
    const outerVal = await nestedRes.outerFuture.read();
    expect(await outerVal.inner.read()).toBe('sync-value');

    // Finish resource completely BEFORE reading the returned rejected Future.
    const taken = hostNested.open(nestedRes.resource).take();
    expect(bgNested).toHaveLength(0);
    await expect(taken.future.read()).rejects.toBe(resourceBoom);

    // Discard call (triggers background dispose of lateResource which creates an unread rejected Future).
    hostNested.cancel(cNested);
    hostNested.close();
    const settledNested: PromiseSettledResult<unknown>[] = [];
    while (settledNested.length < bgNested.length) {
      const batch = bgNested.slice(settledNested.length);
      settledNested.push(...await Promise.allSettled(batch));
    }
    const rejectedNested = settledNested
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason);
    expect(rejectedNested).toEqual([lateDisposeBoom]);
    expect(errorsNested.filter(e => e === resourceBoom)).toHaveLength(0);
    expect(errorsNested.filter(e => e === lateDisposeBoom)).toHaveLength(1);

    // 3. When waitUntil throws synchronously, scope.detach must NOT execute the worker callback in a microtask.
    let detachedRanAfterThrow = false;
    const detachThrowSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const detachThrowCompiled = compile(detachThrowSpace.compose('detach-waituntil-throws', {
      entry: {},
      exit: { ok: required },
      tail: detachThrowSpace.defineStage({
        name: 'detach-waituntil-throws',
        returns: { ok: required },
        execute: async (_facts, scope) => {
          expect(() => scope.detach(() => { detachedRanAfterThrow = true; })).toThrow('waitUntil-closed');
          return { ok: true };
        },
      }),
    }));
    const hostThrow = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => { throw new Error('waitUntil-closed'); },
      assertions: true,
    });
    const cThrow = hostThrow.run(detachThrowCompiled, {}, { services: {} });
    expect(await cThrow).toEqual({ ok: true });
    hostThrow.cancel(cThrow);
    hostThrow.close();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(detachedRanAfterThrow).toBe(false);
  });
});
