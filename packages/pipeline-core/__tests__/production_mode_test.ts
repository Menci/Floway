import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  createHostScope,
  defineSpace,
  required,
} from '../src/index.ts';
import type { Future, Resource } from '../src/index.ts';

describe('Floway pipeline production mode (assertions === false)', () => {
  it('disables deep-freeze and runtime contract checks, short-circuits zero-resource discovery without traversing opaque objects or getters, preserves carried resources across cross-space into, and retains custody and leak checks', async () => {
    let getterCalls = 0;

    interface ProdReq {
      readonly nested: { count: number };
      readonly opaqueWithGetter?: { readonly trap: number };
    }
    interface ProdRes {
      readonly outcome: { readonly handle?: Resource<{ n: number }>; readonly value?: { x: number } };
      readonly future: unknown;
    }

    const space = defineSpace<ProdReq, ProdRes>();

    // 1. Zero-resource pass-through short-circuits custody discovery completely and never freezes or runs getters.
    const passStage = space.defineStage({
      name: 'pass',
      needs: { nested: required },
      through: {
        response: { needs: { outcome: required } },
      },
      execute: async (req, scope) => {
        expect(Object.isFrozen(req)).toBe(false);
        expect(Object.isFrozen(req.nested)).toBe(false);
        return await scope.next(req);
      },
    });

    const scalarEnd = space.defineStage({
      name: 'scalar-end',
      needs: { nested: required },
      returns: { outcome: required },
      execute: async req => ({ outcome: { value: { x: req.nested.count } } }),
    });

    const scalarPipeline = compile(space.compose('scalar', {
      entry: { nested: required },
      exit: { outcome: required },
      stages: [passStage],
      tail: scalarEnd,
    }));

    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      assertions: false,
    });

    const opaqueTrap = Object.defineProperty({}, 'trap', {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return 42;
      },
    });

    // Runtime entry check is skipped when assertions are disabled (extra undeclared key does not throw).
    const input = { nested: { count: 7 }, extraRuntimeKey: opaqueTrap } as { nested: { count: number } };
    const call1 = host.run(scalarPipeline, input, { services: {} });
    const res1 = await call1;
    expect(Object.isFrozen(res1)).toBe(false);
    expect(Object.isFrozen(res1.outcome)).toBe(false);
    expect(Object.isFrozen(res1.outcome.value)).toBe(false);
    expect(getterCalls).toBe(0);
    host.cancel(call1);

    // 2. When resources ARE owned, production discovery reads carryResources in O(top-level keys) without running getters on sibling opaque objects.
    let disposedResource = false;
    const resSpace = defineSpace<
      { leak: boolean },
      { outcome: { handle: Resource<{ n: number }> }; opaque: object; future: Future<{ z: number }> }
    >();

    const resEnd = resSpace.defineStage({
      name: 'resource-end',
      needs: { leak: required },
      returns: { outcome: required, opaque: required, future: required },
      execute: async (req, scope) => {
        const handle = scope.createResource({
          setup: () => ({
            open: () => ({ n: 1 }),
            dispose: async () => {
              await Promise.resolve();
              disposedResource = true;
            },
          }),
        });
        if (req.leak) {
          scope.createResource({
            setup: () => ({ open: () => ({ n: 2 }), dispose: () => {} }),
          });
        }
        const future = scope.createFuture(async () => ({ z: 9 }));
        return {
          outcome: carryResources({ handle }, handle),
          opaque: opaqueTrap,
          future,
        };
      },
    });

    const resPipeline = compile(resSpace.compose('resource-and-future', {
      entry: { leak: required },
      exit: { outcome: required, opaque: required, future: required },
      tail: resEnd,
    }));

    const bg: Promise<unknown>[] = [];
    const prodHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: false,
    });

    const call2 = prodHost.run(resPipeline, { leak: false }, { services: {} });
    const res2 = await call2;
    expect(getterCalls).toBe(0);

    const opened = prodHost.open(res2.outcome.handle);
    expect(opened).toEqual({ n: 1 });
    expect(Object.isFrozen(opened)).toBe(false);

    const futureVal = await res2.future.read();
    expect(futureVal).toEqual({ z: 9 });
    expect(Object.isFrozen(futureVal)).toBe(false);

    prodHost.cancel(call2);

    // Leak check STILL fires in production mode.
    const callLeak = prodHost.run(resPipeline, { leak: true }, { services: {} });
    await expect(callLeak).rejects.toThrow(/unfulfilled resource custody/);
    prodHost.cancel(callLeak);

    // 3. Cross-space `into` transfers carried resources automatically via WeakMap carrier identity without per-space extractors.
    let disposedInner = false;
    interface InnerCarrier {
      readonly innerResource: Resource<number>;
    }

    const outerSpace = defineSpace<{ trigger: boolean }, { carrier: InnerCarrier; ok: boolean }>();
    const innerSpace = defineSpace<{ trigger: boolean }, { carrier: InnerCarrier; ok: boolean }>();

    const innerPipe = innerSpace.compose('inner-pipe', {
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      tail: innerSpace.defineStage({
        name: 'inner-end',
        needs: { trigger: required },
        returns: { carrier: required, ok: required },
        execute: async (_req, scope) => {
          const innerResource = scope.createResource({
            setup: () => ({
              open: () => 123,
              dispose: async () => {
                await Promise.resolve();
                disposedInner = true;
              },
            }),
          });
          return {
            ok: true,
            carrier: carryResources({ innerResource }, innerResource),
          };
        },
      }),
    });

    const outerBridge = outerSpace.defineStage({
      name: 'outer-passthrough-bridge',
      needs: { trigger: required },
      into: {
        toInner: {
          space: innerSpace,
          response: { needs: { ok: required } },
        },
      },
      execute: async (req, scope) => await scope.into.toInner(req),
    });

    const crossProdPipeline = compile(outerSpace.compose('cross-prod', {
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      tail: outerBridge,
      targets: { toInner: innerPipe },
    }));

    const callCross = prodHost.run(crossProdPipeline, { trigger: true }, { services: {} });
    await callCross;
    prodHost.cancel(callCross);

    prodHost.close();
    host.close();
    await Promise.allSettled(bg);

    expect(disposedResource).toBe(true);
    expect(disposedInner).toBe(true);
    expect(getterCalls).toBe(0);
  });
});
