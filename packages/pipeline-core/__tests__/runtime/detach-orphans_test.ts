import { describe, expect, it } from 'vitest';

import {
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineStep,
  defineTerminal,
  required,
  service,
} from '../../src/index.ts';
import type { BackgroundErrorSource, LogEntry } from '../../src/index.ts';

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
      assertions: true,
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
    expect(settled[1]).toEqual({ status: 'rejected', reason: syncErr });
    expect(settled[2]).toEqual({ status: 'rejected', reason: asyncErr });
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
      assertions: true,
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
      assertions: true,
      onBackgroundError: error => { bgErrors.push(error); },
    });

    const call = host.run(compiled, {}, {});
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
    expect(orphanChildSignalAborted).toBe(true);
    expect(rejectedReasons).toEqual(expect.arrayContaining([
      unopenedResourcePanic,
      pendingCallPanic,
    ]));
    expect(bgErrors).toContain(unopenedResourcePanic);
    expect(bgErrors).toContain(pendingCallPanic);
  });
});
