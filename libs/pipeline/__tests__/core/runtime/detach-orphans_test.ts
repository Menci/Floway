import { describe, expect, it } from 'vitest';

import type { Resource } from '../../../src/core/resource.ts';
import { createScopedResource } from '../../../src/core/runtime/host.ts';
import type { BackgroundErrorSource } from '../../../src/core/scope.ts';
import {
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineStep,
  defineTerminal,
  required,
  service,
} from '../../../src/index.ts';
import type { LogEntry } from '../../../src/index.ts';

describe('Floway detach and abnormal-exit orphan cleanup', () => {
  it('runs scope.detach in the next microtask with services and stage logger independent of cancellation, routing sync throws and async rejections to waitUntil, and guards when waitUntil throws', async () => {
    interface Services {
      readonly tag: string;
    }

    const space = defineSpace<Record<never, never>, { ok: boolean }, Services>();
    const syncErr = new Error('detach-sync-throw', { cause: 'sync-cause' });
    const asyncErr = new Error('detach-async-reject', { cause: 'async-cause' });
    const events: string[] = [];
    const logs: LogEntry[] = [];
    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];

    const stage = defineTerminal({
      name: 'detacher',
      services: service<Services>(),
      response: { ok: required<boolean>() },
      execute: async (_req, scope) => {
        let ranSynchronously = false;
        expect(bg).toHaveLength(0);
        scope.detach((services, log) => {
          ranSynchronously = true;
          events.push(`ok:${services.tag}`);
          log.info('detached completed', { tag: services.tag });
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

    const compiled = compile(compose({
      name: 'detach-demo',
      spaces: [space],
      request: {},
      response: { ok: required },
      stages: [stage],
    }));

    const controller = new AbortController();
    const host = createHostScope({
      signal: controller.signal,
      waitUntil: p => { bg.push(p); },
      onLog: entry => { logs.push(entry); },
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, { tag: 'svc-1' });
    expect(await call).toEqual({ ok: true });
    // Abort request signal immediately — detached workers remain independent.
    controller.abort('request-finished');
    host.cancel(call);
    host.close();

    expect(bg).toHaveLength(3);
    const settled = await Promise.allSettled(bg);
    expect(settled[0]).toEqual({ status: 'fulfilled', value: undefined });
    expect(settled[1]).toEqual({ status: 'fulfilled', value: undefined });
    expect(settled[2]).toEqual({ status: 'fulfilled', value: undefined });
    expect(events).toEqual(['ok:svc-1']);
    expect(logs).toEqual([
      { level: 'info', stage: 'detacher', message: 'detached completed', fields: { tag: 'svc-1' } },
    ]);
    expect(bgErrors.some(e => e.error === syncErr && e.source === 'detached-worker')).toBe(true);
    expect(bgErrors.some(e => e.error === asyncErr && e.source === 'detached-worker')).toBe(true);

    // When waitUntil throws synchronously, scope.detach must NOT execute the worker callback in a microtask.
    let detachedRanAfterThrow = false;
    const detachThrowSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const detachThrowCompiled = compile(compose({
      name: 'detach-waituntil-throws',
      spaces: [detachThrowSpace],
      request: {},
      response: { ok: required },
      stages: [defineTerminal({
        name: 'detach-waituntil-throws',
        response: { ok: required<boolean>() },
        execute: async (_req, scope) => {
          expect(() => scope.detach(() => { detachedRanAfterThrow = true; })).toThrow('waitUntil-closed');
          return { ok: true };
        },
      })],
    }));
    const hostThrow = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => { throw new Error('waitUntil-closed'); },
    });
    const cThrow = hostThrow.run(detachThrowCompiled, {}, {});
    expect(await cThrow).toEqual({ ok: true });
    hostThrow.cancel(cThrow);
    hostThrow.close();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(detachedRanAfterThrow).toBe(false);
  });

  it('cleans up unopened resource, moved wrapped resource, and aborts pending child call when a stage throws', async () => {
    const space = defineSpace<Record<never, never>, { ok: boolean }>();

    const stageBoom = new Error('stage-threw-mid-flight');
    const unopenedResourcePanic = new Error('orphan-unopened-resource-panic');
    const pendingCallPanic = new Error('orphan-pending-call-panic');

    let wrappedSourceCleaned = false;
    let wrappedOuterCleaned = false;
    let orphanChildSignalAborted = false;
    let releaseOrphans!: () => void;
    const orphanGate = new Promise<void>(resolve => { releaseOrphans = resolve; });

    const throwingStage = defineStep({
      name: 'throwing-stage',
      execute: async (req, scope) => {
        // 1. Unopened resource that panics when disposed.
        createScopedResource(scope, {
          setup: () => ({
            open: () => {},
            dispose: async () => {
              await orphanGate;
              throw unopenedResourcePanic;
            },
          }),
        });

        // 2. Untransferred outer resource wrapping a moved inner resource.
        const inner = createScopedResource(scope, {
          setup: () => ({
            open: () => 'x',
            dispose: () => { wrappedSourceCleaned = true; },
          }),
        });
        createScopedResource(scope, {
          moveResources: [inner],
          setup: ({ scope: childScope }) => ({
            open: () => childScope.open(inner),
            dispose: () => {
              childScope.discard(inner);
              wrappedOuterCleaned = true;
            },
          }),
        });

        // 3. Pending child call that later panics.
        void scope.next(req);

        throw stageBoom;
      },
    });

    const slowChild = defineTerminal({
      name: 'slow-child',
      response: { ok: required<boolean>() },
      execute: async (_req, scope) => {
        await orphanGate;
        orphanChildSignalAborted = scope.signal.aborted;
        throw pendingCallPanic;
      },
    });

    const compiled = compile(compose({
      name: 'orphan-cleanup',
      spaces: [space],
      request: {},
      response: { ok: required },
      stages: [throwingStage, slowChild],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      onBackgroundError: error => { bgErrors.push(error); },
    });

    const call = host.run(compiled, {}, {});
    await expect(call).rejects.toBe(stageBoom);
    host.cancel(call);
    host.close();

    releaseOrphans();
    await host.drainBackground();
    const settled = await Promise.allSettled(bg);

    expect(wrappedSourceCleaned).toBe(true);
    expect(wrappedOuterCleaned).toBe(true);
    expect(orphanChildSignalAborted).toBe(true);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(bgErrors).toContain(unopenedResourcePanic);
    expect(bgErrors).toContain(pendingCallPanic);
  });

  it('routes omitted onBackgroundError to onLog without double-logging waitUntil, propagates rethrows to waitUntil, swallows waitUntil rejection when onBackgroundError handles it, and drains chained background tasks via drainBackground()', async () => {
    const unhandledBoom = new Error('unhandled-bg-boom');
    const rethrownBoom = new Error('rethrown-bg-boom');
    const handledBoom = new Error('handled-bg-boom');

    // 1. Without onBackgroundError, default handler logs to onLog and fulfills waitUntil (no double-logging).
    const errSpace = defineSpace<{ boom: Error }, { ok: boolean }>();
    const errCompiled = compile(compose({
      name: 'bg-error-routing',
      spaces: [errSpace],
      request: { boom: required },
      response: { ok: required },
      stages: [defineTerminal({
        name: 'bg-thrower',
        request: { boom: required<Error>() },
        response: { ok: required<boolean>() },
        execute: async (req, scope) => {
          scope.detach(() => { throw req.boom; });
          return { ok: true };
        },
      })],
    }));

    const defaultBg: Promise<unknown>[] = [];
    const defaultLogs: LogEntry[] = [];
    const hostWithoutHandler = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { defaultBg.push(p); },
      onLog: entry => { defaultLogs.push(entry); },
    });
    const call1 = hostWithoutHandler.run(errCompiled, { boom: unhandledBoom }, {});
    expect(await call1).toEqual({ ok: true });
    hostWithoutHandler.cancel(call1);
    hostWithoutHandler.close();
    await hostWithoutHandler.drainBackground();
    expect(await Promise.allSettled(defaultBg)).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(defaultLogs).toEqual([{
      level: 'error',
      stage: 'pipeline:host',
      message: 'Background detached worker failed',
      error: unhandledBoom,
    }]);

    // 1b. When onBackgroundError rethrows, waitUntil observes the rejection directly.
    const rethrownBg: Promise<unknown>[] = [];
    const hostRethrowing = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { rethrownBg.push(p); },
      onBackgroundError: error => { throw error; },
    });
    const call1b = hostRethrowing.run(errCompiled, { boom: rethrownBoom }, {});
    expect(await call1b).toEqual({ ok: true });
    hostRethrowing.cancel(call1b);
    hostRethrowing.close();
    await hostRethrowing.drainBackground();
    expect(await Promise.allSettled(rethrownBg)).toEqual([{ status: 'rejected', reason: rethrownBoom }]);

    // 2. With onBackgroundError, waitUntil receives a fulfilling promise (no double-logging).
    const handledBg: Promise<unknown>[] = [];
    const handledErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const hostWithHandler = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { handledBg.push(p); },
      onBackgroundError: (error, source) => { handledErrors.push({ error, source }); },
    });
    const call2 = hostWithHandler.run(errCompiled, { boom: handledBoom }, {});
    expect(await call2).toEqual({ ok: true });
    hostWithHandler.cancel(call2);
    hostWithHandler.close();
    await hostWithHandler.drainBackground();
    expect(await Promise.allSettled(handledBg)).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(handledErrors).toEqual([{ error: handledBoom, source: 'detached-worker' }]);

    // 3. drainBackground() waits until chained background tasks (spawned by earlier background tasks) all complete.
    const trace: string[] = [];
    const followUpSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const followUpCompiled = compile(compose({
      name: 'chained-follow-up',
      spaces: [followUpSpace],
      request: {},
      response: { ok: required },
      stages: [defineTerminal({
        name: 'follow-up-stage',
        response: { ok: required<boolean>() },
        execute: async (_req, scope) => {
          scope.detach(async () => {
            await new Promise(resolve => setTimeout(resolve, 10));
            trace.push('detached-2-done');
          });
          return { ok: true };
        },
      })],
    }));

    interface ChainServices {
      readonly spawnSecond: () => Promise<void>;
    }
    const chainSpace = defineSpace<Record<never, never>, { ok: boolean }, ChainServices>();
    const chainCompiled = compile(compose({
      name: 'chained-bg',
      spaces: [chainSpace],
      request: {},
      response: { ok: required },
      stages: [defineTerminal({
        name: 'chain-stage',
        services: service<ChainServices>(),
        response: { ok: required<boolean>() },
        execute: async (_req, scope) => {
          // Chained async resource disposal: outer dispose resolves -> child scope cleans up moved inner async dispose.
          const inner = createScopedResource(scope, {
            setup: () => ({
              open: () => 'inner',
              dispose: async () => {
                await new Promise(resolve => setTimeout(resolve, 10));
                trace.push('inner-dispose-done');
              },
            }),
          });
          const outer = createScopedResource(scope, {
            moveResources: [inner],
            setup: () => ({
              open: () => 'outer',
              dispose: async () => {
                await new Promise(resolve => setTimeout(resolve, 10));
                trace.push('outer-dispose-done');
              },
            }),
          });
          scope.discard(outer);

          // Chained detached worker: detached-1 triggers a follow-up pipeline that spawns detached-2.
          scope.detach(async services => {
            await new Promise(resolve => setTimeout(resolve, 10));
            trace.push('detached-1-done');
            await services.spawnSecond();
          });

          return { ok: true };
        },
      })],
    }));

    const chainHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
    });
    const chainCall = chainHost.run(chainCompiled, {}, {
      spawnSecond: async () => {
        const sub = chainHost.run(followUpCompiled, {}, {});
        await sub;
        chainHost.cancel(sub);
      },
    });
    expect(await chainCall).toEqual({ ok: true });
    chainHost.cancel(chainCall);

    await chainHost.drainBackground();
    chainHost.close();

    expect(trace).toEqual(expect.arrayContaining([
      'outer-dispose-done',
      'inner-dispose-done',
      'detached-1-done',
      'detached-2-done',
    ]));
    expect(trace.indexOf('outer-dispose-done')).toBeLessThan(trace.indexOf('inner-dispose-done'));
    expect(trace.indexOf('detached-1-done')).toBeLessThan(trace.indexOf('detached-2-done'));
  });

  it('transfers live child calls and resources via scope.detach({ moveCalls, moveResources }), enforces normal-exit leak checks, and cleans up on throw', async () => {
    const space = defineSpace<
      { mode: 'drain-ok' | 'leak-call' | 'worker-throw' },
      { foreground: string }
    >();

    let releaseChild!: () => void;
    let childGate = new Promise<void>(resolve => { releaseChild = resolve; });
    let childSignalAborted = false;
    let leafSignal: AbortSignal | null = null;
    let resourceDisposed = false;
    let workerObservedValue = '';

    const leaf = defineTerminal({
      name: 'detached-move-leaf',
      request: { mode: required<'drain-ok' | 'leak-call' | 'worker-throw'>() },
      response: { foreground: required<string>(), res: required<Resource<string>>() },
      execute: async (_req, scope) => {
        leafSignal = scope.signal;
        await childGate;
        childSignalAborted = scope.signal.aborted;
        const res = createScopedResource(scope, {
          setup: ({ control }) => ({
            open: () => {
              control.finish();
              return 'moved-payload';
            },
            dispose: () => {
              resourceDisposed = true;
            },
          }),
        });
        return { foreground: 'leaf-done', res };
      },
    });

    const leafSpace = defineSpace<
      { mode: 'drain-ok' | 'leak-call' | 'worker-throw' },
      { foreground: string; res: Resource<string> }
    >();
    const leafCompiled = compile(compose({
      name: 'detached-move-leaf-pipeline',
      spaces: [leafSpace],
      request: { mode: required },
      response: { foreground: required, res: required },
      stages: [leaf],
    }));

    const parent = defineTerminal({
      name: 'detached-move-parent',
      request: { mode: required<'drain-ok' | 'leak-call' | 'worker-throw'>() },
      response: { foreground: required<string>() },
      execute: async (req, scope) => {
        const childController = new AbortController();
        const childCall = scope.run(leafCompiled, req, {}, { signal: childController.signal });
        scope.detach(async (_services, _log, detached) => {
          if (req.mode === 'worker-throw') {
            throw new Error('detached-worker-boom');
          }
          const res = await childCall;
          workerObservedValue = detached.open(res.res);
          if (req.mode === 'drain-ok') {
            detached.cancel(childCall);
          }
        }, { moveCalls: [childCall] });
        return { foreground: 'returned-early' };
      },
    });

    const compiled = compile(compose({
      name: 'detached-move-root',
      spaces: [space],
      request: { mode: required },
      response: { foreground: required },
      stages: [parent],
    }));

    // 1. Normal handoff: parent returns immediately while detached worker awaits childCall and opens its Resource.
    const parentAbort = new AbortController();
    const bgErrors1: unknown[] = [];
    const host1 = createHostScope({
      signal: parentAbort.signal,
      waitUntil: () => {},
      onBackgroundError: err => { bgErrors1.push(err); },
    });
    const call1 = host1.run(compiled, { mode: 'drain-ok' }, {});
    expect(await call1).toEqual({ foreground: 'returned-early' });
    parentAbort.abort(new Error('foreground-left'));
    host1.cancel(call1);
    host1.close();
    releaseChild();
    await host1.drainBackground();
    expect(childSignalAborted).toBe(false);
    expect(workerObservedValue).toBe('moved-payload');
    expect(bgErrors1).toEqual([]);

    // 2. Forgetting detached.cancel(childCall) reports a custody leak via onBackgroundError and cleans up leaked calls.
    childGate = new Promise<void>(resolve => { releaseChild = resolve; });
    leafSignal = null;
    const bgErrors2: unknown[] = [];
    const host2 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      onBackgroundError: err => { bgErrors2.push(err); },
    });
    const call2 = host2.run(compiled, { mode: 'leak-call' }, {});
    expect(await call2).toEqual({ foreground: 'returned-early' });
    host2.cancel(call2);
    host2.close();
    releaseChild();
    await host2.drainBackground();
    expect(leafSignal!.aborted).toBe(true);
    expect(bgErrors2).toHaveLength(1);
    expect(bgErrors2[0]).toBeInstanceOf(Error);

    // 3. Throwing inside the detached worker aborts moved childCall and cleans up custody.
    childGate = new Promise<void>(resolve => { releaseChild = resolve; });
    resourceDisposed = false;
    const bgErrors3: unknown[] = [];
    const host3 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      onBackgroundError: err => { bgErrors3.push(err); },
    });
    const call3 = host3.run(compiled, { mode: 'worker-throw' }, {});
    expect(await call3).toEqual({ foreground: 'returned-early' });
    host3.cancel(call3);
    host3.close();
    releaseChild();
    await host3.drainBackground();
    expect(childSignalAborted).toBe(true);
    expect(resourceDisposed).toBe(true);
    expect(bgErrors3.some(e => e instanceof Error && e.message === 'detached-worker-boom')).toBe(true);
  });
});
