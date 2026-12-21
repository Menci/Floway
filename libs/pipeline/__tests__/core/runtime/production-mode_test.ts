import { describe, expect, it } from 'vitest';

import type { Resource } from '../../../src/core/resource.ts';
import { createHostScope as createCoreHostScope, createScopedResource } from '../../../src/core/runtime/host.ts';
import {
  carryResources,
  compile,
  compose,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  required,
} from '../../../src/index.ts';

describe('Floway pipeline production mode (assertions === false)', () => {
  it('disables deep-freeze and runtime contract checks, short-circuits zero-resource discovery without traversing opaque objects or getters, preserves carried resources and projection across cross-space branches, and retains custody and leak checks', async () => {
    let getterCalls = 0;

    interface ProdReq {
      readonly nested: { count: number };
      readonly opaqueWithGetter?: { readonly trap: number };
    }
    interface ProdRes {
      readonly outcome: { readonly handle?: Resource<{ n: number }>; readonly value?: { x: number } };
    }

    const space = defineSpace<ProdReq, ProdRes>();

    // 1. Zero-resource pass-through short-circuits custody discovery completely and never freezes or runs getters.
    const passStage = defineStep({
      name: 'pass',
      request: { needs: { nested: required<{ count: number }>() } },
      response: { needs: { outcome: required<ProdRes['outcome']>() } },
      execute: async (req, scope) => {
        expect(Object.isFrozen(req)).toBe(false);
        expect(Object.isFrozen(req.nested)).toBe(false);
        return await scope.next(req);
      },
    });

    const scalarEnd = defineTerminal({
      name: 'scalar-end',
      request: { nested: required<{ count: number }>() },
      response: { outcome: required<ProdRes['outcome']>() },
      execute: async req => ({ outcome: { value: { x: req.nested.count } } }),
    });

    const scalarPipeline = compile(compose({
      name: 'scalar',
      spaces: [space],
      request: { nested: required },
      response: { outcome: required },
      stages: [passStage, scalarEnd],
    }));

    const host = createCoreHostScope({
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

    // Runtime request check is skipped when assertions are disabled (extra undeclared key does not throw).
    const request = { nested: { count: 7 }, extraRuntimeKey: opaqueTrap } as { nested: { count: number } };
    const call1 = host.run(scalarPipeline, request, {});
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
      { outcome: { handle: Resource<{ n: number }> }; opaque: object }
    >();

    const resEnd = defineTerminal({
      name: 'resource-end',
      request: { leak: required<boolean>() },
      response: {
        outcome: required<{ handle: Resource<{ n: number }> }>(),
        opaque: required<object>(),
      },
      execute: async (req, scope) => {
        const handle = createScopedResource(scope, {
          setup: () => ({
            open: () => ({ n: 1 }),
            dispose: async () => {
              await Promise.resolve();
              disposedResource = true;
            },
          }),
        });
        if (req.leak) {
          createScopedResource(scope, {
            setup: () => ({ open: () => ({ n: 2 }), dispose: () => {} }),
          });
        }
        return {
          outcome: carryResources({ handle }, handle),
          opaque: opaqueTrap,
        };
      },
    });

    const resPipeline = compile(compose({
      name: 'resource-prod',
      spaces: [resSpace],
      request: { leak: required },
      response: { outcome: required, opaque: required },
      stages: [resEnd],
    }));

    const bg: Promise<unknown>[] = [];
    const prodHost = createCoreHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: false,
    });

    const call2 = prodHost.run(resPipeline, { leak: false }, {});
    const res2 = await call2;
    expect(getterCalls).toBe(0);

    const opened = prodHost.open(res2.outcome.handle);
    expect(opened).toEqual({ n: 1 });
    expect(Object.isFrozen(opened)).toBe(false);

    prodHost.cancel(call2);

    // Leak check STILL fires in production mode.
    const callLeak = prodHost.run(resPipeline, { leak: true }, {});
    await expect(callLeak).rejects.toThrow(/unfulfilled resource custody/);
    prodHost.cancel(callLeak);

    // 3. Cross-space branch transfers carried resources via WeakMap carrier identity and projects away undeclared outer keys.
    let disposedInner = false;
    let sawOuterDropped = false;
    interface InnerCarrier {
      readonly innerResource: Resource<number>;
    }

    const outerSpace = defineSpace<{ trigger: boolean; outerOnly: object }, { carrier: InnerCarrier; ok: boolean }>();
    const innerSpace = defineSpace<{ trigger: boolean }, { carrier: InnerCarrier; ok: boolean }>();

    const innerPipe = compose({
      name: 'inner-pipe',
      spaces: [innerSpace],
      request: { trigger: required },
      response: { carrier: required, ok: required },
      stages: [defineTerminal({
        name: 'inner-end',
        request: { trigger: required<boolean>() },
        response: { carrier: required<InnerCarrier>(), ok: required<boolean>() },
        execute: async (req, scope) => {
          sawOuterDropped = !Object.hasOwn(req, 'outerOnly');
          const innerResource = createScopedResource(scope, {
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
      })],
    });

    const outerBridge = defineBranch({
      name: 'outer-passthrough-bridge',
      request: { trigger: required<boolean>() },
      to: {
        toInner: {
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (req, scope) => await scope.to.toInner(req),
    });

    const crossProdPipeline = compile(compose({
      name: 'cross-prod',
      spaces: [outerSpace],
      request: { trigger: required, outerOnly: required },
      response: { carrier: required, ok: required },
      stages: [outerBridge.to({ toInner: innerPipe })],
    }));

    const callCross = prodHost.run(crossProdPipeline, { trigger: true, outerOnly: opaqueTrap }, {});
    await callCross;
    prodHost.cancel(callCross);

    prodHost.close();
    host.close();
    await Promise.allSettled(bg);

    expect(disposedResource).toBe(true);
    expect(disposedInner).toBe(true);
    expect(sawOuterDropped).toBe(true);
    expect(getterCalls).toBe(0);
  });
});
