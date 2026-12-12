import { describe, expect, it } from 'vitest';

import { createScopedResource } from '../../src/core/runtime/host.ts';
import {
  carryResources,
  compile,
  compose,
  createHostScope,
  defineSpace,
  defineStep,
  defineTerminal,
  optional,
  required,
} from '../../src/index.ts';
import type { BackgroundErrorSource, Resource } from '../../src/index.ts';

describe('Floway linear Resource lifecycle, move, settle, and dispose semantics', () => {
  it('supports opening, natural finish, soft settle auto-dispose, explicit discard, and background dispose panic reporting', async () => {
    type ResourceMode = 'finish' | 'settle' | 'discard' | 'dispose-panic' | 'leak-unopened' | 'leak-opened';
    const space = defineSpace<
      { mode: ResourceMode },
      { value: number }
    >();

    const disposeBoom = new Error('resource-dispose-boom', { cause: 'io-err' });
    const events: string[] = [];

    const stage = defineTerminal({
      name: 'resource-driver',
      request: { mode: required<ResourceMode>() },
      response: { value: required<number>() },
      execute: async (req, scope) => {
        const res = createScopedResource(scope, {
          setup: ({ control }) => ({
            open: discard => ({
              complete: () => {
                events.push('finish');
                control.finish();
              },
              settle: () => {
                events.push('settle');
                control.settle();
              },
              discard,
            }),
            dispose: async () => {
              await Promise.resolve();
              events.push(`dispose:${req.mode}`);
              if (req.mode === 'dispose-panic') throw disposeBoom;
            },
          }),
        });

        if (req.mode === 'leak-unopened') return { value: 0 };

        const handle = scope.open(res);
        // Double open fails on custody.
        expect(() => scope.open(res)).toThrow(/unopened custody/);

        if (req.mode === 'finish') {
          handle.complete();
          return { value: 1 };
        }
        if (req.mode === 'settle') {
          handle.settle();
          return { value: 2 };
        }
        if (req.mode === 'discard' || req.mode === 'dispose-panic') {
          handle.discard();
          // Idempotent soft discard from open handle; strict scope.discard fails once custody ends.
          handle.discard();
          expect(() => scope.discard(res)).toThrow(/active custody/);
          return { value: 3 };
        }
        // leak-opened: neither finished, settled, nor discarded
        return { value: 4 };
      },
    });

    const compiled = compile(compose({
      name: 'resource-modes',
      spaces: [space],
      request: { mode: required },
      response: { value: required },
      stages: [stage],
    }));

    // 1. Natural finish: zero dispose, zero waitUntil tasks.
    const bgFinish: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgFinish.push(p); } });
    const c1 = host1.run(compiled, { mode: 'finish' }, {});
    expect(await c1).toEqual({ value: 1 });
    host1.cancel(c1);
    host1.close();
    expect(bgFinish).toHaveLength(0);
    expect(events).toEqual(['finish']);

    // 2. Soft settle: no leak panic on normal exit, auto-disposes in background.
    events.length = 0;
    const bgSettle: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgSettle.push(p); } });
    const c2 = host2.run(compiled, { mode: 'settle' }, {});
    expect(await c2).toEqual({ value: 2 });
    host2.cancel(c2);
    host2.close();
    expect((await Promise.allSettled(bgSettle)).every(r => r.status === 'fulfilled')).toBe(true);
    expect(events).toEqual(['settle', 'dispose:settle']);

    // 3. Background dispose panic routed with 'resource-dispose' and original error.
    const bgPanic: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host3 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });
    const c3 = host3.run(compiled, { mode: 'dispose-panic' }, {});
    expect(await c3).toEqual({ value: 3 });
    host3.cancel(c3);
    host3.close();
    expect(await Promise.allSettled(bgPanic)).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(bgErrors).toContainEqual({ error: disposeBoom, source: 'resource-dispose' });

    // 4. Unopened and opened leaks fail loudly at stage exit while still disposing orphans.
    for (const mode of ['leak-unopened', 'leak-opened'] as const) {
      events.length = 0;
      const bgLeak: Promise<unknown>[] = [];
      const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); } });
      const cLeak = hostLeak.run(compiled, { mode }, {});
      await expect(cLeak).rejects.toThrow(/unfulfilled resource custody/);
      hostLeak.cancel(cLeak);
      hostLeak.close();
      await Promise.allSettled(bgLeak);
      expect(events).toContain(`dispose:${mode}`);
    }
  });

  it('moves unopened resources atomically into child resource scopes with polymorphic next/to and enforces child-scope leak checks', async () => {
    interface Puller {
      readonly pullAll: () => Promise<string[]>;
    }

    const space = defineSpace<
      { round: number; forgetCancel?: boolean },
      { handle: Resource<Puller> }
    >();

    const wrapper = defineStep({
      name: 'wrapper',
      request: {
        needs: { round: required<number>(), forgetCancel: optional<boolean>() },
        provides: { round: required<number>() },
      },
      response: {
        needs: { handle: required<Resource<Puller>>() },
        provides: { handle: required<Resource<Puller>>() },
      },
      execute: async (req, scope) => {
        const round1 = await scope.next(req);
        const combined = createScopedResource<Puller, typeof scope>(scope, {
          moveResources: [round1.handle],
          setup: ({ scope: child, control }) => {
            const inner = child.open(round1.handle);
            return {
              open: () => ({
                pullAll: async () => {
                  try {
                    const out = await inner.pullAll();
                    const call2 = child.next({ ...req, round: 2 });
                    try {
                      const round2 = await call2;
                      const inner2 = child.open(round2.handle);
                      out.push(...await inner2.pullAll());
                    } finally {
                      if (req.forgetCancel !== true) child.cancel(call2);
                    }
                    control.finish();
                    return out;
                  } catch (error) {
                    control.fail();
                    throw error;
                  }
                },
              }),
              dispose: () => {},
            };
          },
        });
        return { ...round1, handle: combined };
      },
    });

    const source = defineTerminal({
      name: 'source',
      request: { round: required<number>() },
      response: { handle: required<Resource<Puller>>() },
      execute: async (req, scope) => ({
        handle: createScopedResource<Puller, typeof scope>(scope, {
          setup: ({ control }) => ({
            open: () => ({
              pullAll: async () => {
                control.finish();
                return [`r${req.round}`];
              },
            }),
            dispose: () => {},
          }),
        }),
      }),
    });

    const compiled = compile(compose({
      name: 'move-demo',
      spaces: [space],
      request: { round: required, forgetCancel: optional },
      response: { handle: required },
      stages: [wrapper, source],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });

    // Clean 2-round pull using moved resource + child.next().
    const c1 = host.run(compiled, { round: 1 }, {});
    const res1 = await c1;
    expect(await host.open(res1.handle).pullAll()).toEqual(['r1', 'r2']);
    host.cancel(c1);

    // Forgetting to cancel child call inside resource child scope triggers leak error on control.finish().
    const bgLeak: Promise<unknown>[] = [];
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); } });
    const c2 = hostLeak.run(compiled, { round: 1, forgetCancel: true }, {});
    const res2 = await c2;
    await expect(hostLeak.open(res2.handle).pullAll()).rejects.toThrow(/uncancelled child call/);
    hostLeak.cancel(c2);
    hostLeak.close();
    await Promise.allSettled(bgLeak);

    // Reject moving an already-opened resource, and validate carryResources rejects non-resources.
    const invalidSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const invalidCompiled = compile(compose({
      name: 'invalid-move',
      spaces: [invalidSpace],
      request: {},
      response: { ok: required },
      stages: [defineTerminal({
        name: 'invalid-move',
        response: { ok: required<boolean>() },
        execute: async (_req, scope) => {
          expect(() => carryResources({}, {} as unknown as Resource<unknown>)).toThrow(/Invalid Resource/);
          const r = createScopedResource(scope, {
            setup: () => ({ open: () => 1, dispose: () => {} }),
          });
          scope.open(r);
          try {
            expect(() => createScopedResource(scope, {
              moveResources: [r],
              setup: () => ({ open: () => 2, dispose: () => {} }),
            })).toThrow(/unopened custody/);
          } finally {
            scope.discard(r);
          }
          return { ok: true };
        },
      })],
    }));
    const cInvalid = host.run(invalidCompiled, {}, {});
    expect(await cInvalid).toEqual({ ok: true });
    host.cancel(cInvalid);
    host.close();
  });

  it('moves active child calls atomically via moveCalls and rejects invalid, duplicate, or opened-resource calls', async () => {
    const space = defineSpace<
      { mode: 'pending' | 'fulfilled' | 'opened-reject' | 'duplicate-reject' | 'invalid-reject' },
      { result: Resource<() => Promise<string>> }
    >();

    let releasePending!: () => void;
    const pendingGate = new Promise<void>(resolve => { releasePending = resolve; });
    const innerDisposed: string[] = [];

    const childSpace = defineSpace<
      { kind: 'pending' | 'fast' },
      { handle: Resource<string> }
    >();
    const childCompiled = compile(compose({
      name: 'moved-call-child',
      spaces: [childSpace],
      request: { kind: required },
      response: { handle: required },
      stages: [defineTerminal({
        name: 'moved-call-child-end',
        request: { kind: required<'pending' | 'fast'>() },
        response: { handle: required<Resource<string>>() },
        execute: async (req, scope) => {
          if (req.kind === 'pending') await pendingGate;
          return {
            handle: createScopedResource(scope, {
              setup: ({ control }) => ({
                open: () => {
                  control.finish();
                  return `child:${req.kind}`;
                },
                dispose: () => { innerDisposed.push(req.kind); },
              }),
            }),
          };
        },
      })],
    }));

    const driver = defineTerminal({
      name: 'move-calls-driver',
      request: { mode: required<'pending' | 'fulfilled' | 'opened-reject' | 'duplicate-reject' | 'invalid-reject'>() },
      response: { result: required<Resource<() => Promise<string>>>() },
      execute: async (req, scope) => {
        if (req.mode === 'invalid-reject') {
          expect(() => createScopedResource(scope, {
            moveCalls: [Promise.resolve('not-a-call')],
            setup: () => ({ open: () => async () => 'x', dispose: () => {} }),
          })).toThrow(/Invalid or already-cancelled call/);
          return {
            result: createScopedResource(scope, {
              setup: ({ control }) => ({ open: () => async () => { control.finish(); return 'rejected-invalid'; }, dispose: () => {} }),
            }),
          };
        }

        const sub = scope.run(childCompiled, { kind: req.mode === 'pending' ? 'pending' : 'fast' }, {});

        if (req.mode === 'duplicate-reject') {
          expect(() => createScopedResource(scope, {
            moveCalls: [sub, sub],
            setup: () => ({ open: () => async () => 'x', dispose: () => {} }),
          })).toThrow(/duplicate call/);
          scope.cancel(sub);
          return {
            result: createScopedResource(scope, {
              setup: ({ control }) => ({ open: () => async () => { control.finish(); return 'rejected-dup'; }, dispose: () => {} }),
            }),
          };
        }

        if (req.mode === 'opened-reject') {
          const res = await sub;
          // Opening the returned resource releases/consumes it on `scope`, so moving `sub` must fail.
          expect(scope.open(res.handle)).toBe('child:fast');
          expect(() => createScopedResource(scope, {
            moveCalls: [sub],
            setup: () => ({ open: () => async () => 'x', dispose: () => {} }),
          })).toThrow(/unopened custody of its returned resources/);
          scope.cancel(sub);
          return {
            result: createScopedResource(scope, {
              setup: ({ control }) => ({ open: () => async () => { control.finish(); return 'rejected-opened'; }, dispose: () => {} }),
            }),
          };
        }

        if (req.mode === 'fulfilled') {
          await sub;
        }

        const wrapped = createScopedResource(scope, {
          moveCalls: [sub],
          setup: ({ scope: child, control }) => ({
            open: () => async () => {
              try {
                const settled = await sub;
                const val = child.open(settled.handle);
                child.cancel(sub);
                control.finish();
                return val;
              } catch (error) {
                control.fail();
                throw error;
              }
            },
            dispose: () => {},
          }),
        });
        // Original scope no longer owns `sub`.
        expect(() => scope.cancel(sub)).toThrow(/Invalid or already-cancelled call/);
        return { result: wrapped };
      },
    });

    const compiled = compile(compose({
      name: 'move-calls-suite',
      spaces: [space],
      request: { mode: required },
      response: { result: required },
      stages: [driver],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });

    const cPending = host.run(compiled, { mode: 'pending' }, {});
    const resPending = await cPending;
    const readPending = host.open(resPending.result)();
    releasePending();
    expect(await readPending).toBe('child:pending');
    host.cancel(cPending);

    for (const [mode, expected] of [
      ['fulfilled', 'child:fast'],
      ['invalid-reject', 'rejected-invalid'],
      ['duplicate-reject', 'rejected-dup'],
      ['opened-reject', 'rejected-opened'],
    ] as const) {
      const c = host.run(compiled, { mode }, {});
      const r = await c;
      expect(await host.open(r.result)()).toBe(expected);
      host.cancel(c);
    }

    host.close();
    // Only the rejected `duplicate-reject` sub-call's unopened resource was
    // disposed on explicit `scope.cancel(sub)`; the moved `pending` and
    // `fulfilled` calls finished naturally without disposal.
    expect(innerDisposed).toEqual(['fast']);
  });
});
