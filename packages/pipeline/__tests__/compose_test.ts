import { expect, it } from 'vitest';

import { hostFor } from './run-fixture.ts';
import { asEntry, defineFacts, defineStage, optional, required } from '../src/index.ts';
import type { Pipeline } from '../src/index.ts';

it('derives entry and exit maps exactly, rejects disagreements, and enforces consumption order and in-place answer coverage', () => {
  type Rq = { a: string; b: number; opt: boolean };
  type Rs = { x: string; y: number };
  const space = defineFacts<Rq, Rs>();

  const consumesA = space.defineStage({
    name: 'consumes-a',
    through: {
      request: { needs: { a: required<string>() }, consumes: ['a'], provides: { b: required<number>() } },
      response: { needs: { x: required<string>() }, provides: { y: required<number>() } },
    },
    execute: async (facts, scope) => {
      const { a, ...rest } = facts;
      const back = await scope.next({ ...rest, b: a.length });
      return { ...back, y: back.x.length };
    },
  });

  const needsA = space.defineStage({
    name: 'needs-a',
    request: { needs: { a: required<string>() } },
    return: { provides: { x: required<string>() } },
    execute: async ({ a }) => ({ x: a }),
  });

  const needsB = space.defineStage({
    name: 'needs-b',
    request: { needs: { b: required<number>() } },
    return: { provides: { x: required<string>() } },
    execute: async ({ b }) => ({ x: String(b) }),
  });

  // Consumed request key cannot be required later without being provided again.
  expect(() => space.compose('consumed-then-required', {
    entry: { a: required<string>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [consumesA],
    ending: needsA,
  })).toThrow('requires "a" after it was consumed');

  // Disagreement on entry or exit is rejected synchronously.
  expect(() => space.compose('entry-extra', {
    entry: { a: required<string>(), opt: optional<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [consumesA],
    ending: needsB,
  })).toThrow('entry disagrees with the stages on "opt"');

  expect(() => space.compose('exit-missing', {
    entry: { a: required<string>() },
    exit: { x: required<string>() },
    stages: [consumesA],
    ending: needsB,
  })).toThrow('exit disagrees with the stages on "y"');

  // In-place return missing a downstream required response key is rejected.
  const badInPlace = space.defineStage({
    name: 'bad-in-place',
    through: {},
    return: { provides: {} },
    execute: async () => ({}),
  });
  expect(() => space.compose('bad-in-place-coverage', {
    entry: { a: required<string>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [consumesA, badInPlace],
    ending: needsB,
  })).toThrow('consumes-a child response does not guarantee "x"');

  // Valid composition succeeds.
  const valid = space.compose('valid', {
    entry: { a: required<string>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [consumesA],
    ending: needsB,
  });
  expect(() => asEntry(valid)).not.toThrow();
});

it('supports space-free defineStage and omitted empty sides in composition and execution', async () => {
  interface Svc { readonly multiplier: number }
  type Rq = { raw: string; count: number };
  type Rs = { total: number };
  const space = defineFacts<Rq, Rs, Svc>();

  const trimStage = defineStage({
    name: 'trim',
    through: {
      request: { needs: { raw: required<string>() }, provides: { raw: required<string>() } },
    },
    execute: async (facts, scope) => await scope.next({ ...facts, raw: facts.raw.trim() }),
  });

  const scaleStage = defineStage<Svc>()({
    name: 'scale',
    through: {
      response: { needs: { total: required<number>() }, provides: { total: required<number>() } },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      return { ...back, total: back.total * scope.services.multiplier };
    },
  });

  const end = space.defineStage({
    name: 'end',
    request: { needs: { raw: required<string>(), count: required<number>() } },
    return: { provides: { total: required<number>() } },
    execute: async ({ raw, count }) => ({ total: raw.length + count }),
  });

  const entry = asEntry(space.compose('free-stages', {
    entry: { raw: required<string>(), count: required<number>() },
    exit: { total: required<number>() },
    stages: [trimStage, scaleStage],
    ending: end,
  }));

  const { host, services } = hostFor<Svc>({ multiplier: 3 });
  const call = host.run(entry, { raw: '  hi  ', count: 5 }, { services });
  expect(await call).toEqual({ total: 21 });
  host.abort(call).discard();
  host.close();
});

it('distinguishes single homogeneous into edges from named maps strictly by own data descriptors and allowed keys and rejects into.request.needs', () => {
  type Rq = { a: string };
  type Rs = { b: number };
  const space = defineFacts<Rq, Rs>();
  const otherSpace = defineFacts<Rq, Rs>();

  // Valid single edge (with request+response, request-only, response-only, or target-only).
  expect(() => space.defineStage({
    name: 'single-both',
    into: { request: {}, response: {} },
    execute: async (facts, scope) => await scope.into.a!(facts),
  })).not.toThrow();
  expect(() => space.defineStage({
    name: 'single-req-only',
    into: { request: { provides: { a: required<string>() } } },
    execute: async (facts, scope) => await scope.into.a!({ ...facts, a: 'x' }),
  })).not.toThrow();
  expect(() => space.defineStage({
    name: 'single-target-only',
    into: { target: otherSpace },
    execute: async (facts, scope) => await scope.into.a!(facts),
  })).not.toThrow();

  // Named map whose targets are literally named `request`, `response`, and `target`.
  const trickyNamed = space.defineStage({
    name: 'named-shadowing',
    into: {
      request: { request: {}, response: {} },
      response: { request: {}, response: {} },
      target: { request: {}, response: {} },
    },
    execute: async (facts, scope) => await scope.into.request(facts),
  });
  const leaf = space.compose('leaf', {
    entry: {},
    exit: {},
    stages: [],
    ending: space.defineStage({
      name: 'leaf-end',
      return: {},
      execute: async () => ({}),
    }),
  });
  expect(() => asEntry(space.compose('shadow-pipe', {
    entry: {},
    exit: {},
    stages: [],
    ending: trickyNamed,
    targets: { request: leaf, response: leaf, target: leaf },
  }))).not.toThrow();

  // Rejects into[k].request.needs (both homogeneous and named).
  expect(() => space.defineStage({
    name: 'bad-homogeneous-needs',
    into: { request: { needs: { a: required<string>() } }, response: {} } as never,
    execute: async () => ({}) as never,
  })).toThrow('must not declare "needs"');
  expect(() => space.defineStage({
    name: 'bad-named-needs',
    into: { peer: { request: { needs: { a: required<string>() } }, response: {} } } as never,
    execute: async () => ({}) as never,
  })).toThrow('must not declare "needs"');

  // Rejects prototype-inherited keys, symbol keys, accessors, empty maps, unknown keys, non-FactSpace target.
  const inheritedInto = Object.create({ request: {}, response: {} });
  expect(() => space.defineStage({
    name: 'proto-into',
    into: inheritedInto,
    execute: async () => ({}) as never,
  })).toThrow('into declaration');

  expect(() => space.defineStage({
    name: 'symbol-into',
    into: { request: {}, response: {}, [Symbol('leak')]: 1 } as never,
    execute: async () => ({}) as never,
  })).toThrow('symbol keys');

  expect(() => space.defineStage({
    name: 'getter-into',
    into: { get request() { return {}; }, response: {} } as never,
    execute: async () => ({}) as never,
  })).toThrow('accessor property "request"');

  expect(() => space.defineStage({
    name: 'empty-into',
    into: {} as never,
    execute: async () => ({}) as never,
  })).toThrow('empty into declaration');

  expect(() => space.defineStage({
    name: 'extra-edge-key',
    into: { request: {}, response: {}, extra: 1 } as never,
    execute: async () => ({}) as never,
  })).toThrow();

  expect(() => space.defineStage({
    name: 'non-space-target',
    into: { request: {}, response: {}, target: {} } as never,
    execute: async () => ({}) as never,
  })).toThrow();

  expect(() => space.defineStage({
    name: 'non-space-target-named',
    into: { peer: { request: {}, target: {} } } as never,
    execute: async () => ({}) as never,
  })).toThrow('FactSpace');

  expect(() => space.defineStage({
    name: 'undefined-target-named',
    into: { peer: { request: {}, target: undefined } } as never,
    execute: async () => ({}) as never,
  })).toThrow('FactSpace');
});

it('rejects undeclared optional target entry keys and consumed keys not re-provided across into boundaries', () => {
  type Rq = { req: string; opt: string };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();

  const targetNeedsOpt = space.compose('target-opt', {
    entry: { req: required<string>(), opt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'target-opt-end',
      request: { needs: { req: required<string>(), opt: optional<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  // 1. Silent blind passthrough of undeclared optional target entry key is rejected.
  const blindCaller = space.compose('blind-caller', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'blind-end',
      request: { needs: { req: required<string>() } },
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: targetNeedsOpt },
  });
  expect(() => asEntry(blindCaller)).toThrow('does not provide or declare optional target key "opt"');

  // 2. Consuming `opt` on a caller stage does NOT satisfy target's optional entry key!
  const consumesOptStage = space.defineStage({
    name: 'consume-opt',
    through: {
      request: { needs: { opt: optional<string>() }, consumes: ['opt'] },
    },
    execute: async (facts, scope) => {
      const { opt: _, ...rest } = facts;
      return await scope.next(rest);
    },
  });
  const consumedInStage = space.compose('consumed-in-stage', {
    entry: { req: required<string>(), opt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [consumesOptStage],
    ending: space.defineStage({
      name: 'end-after-consume',
      request: { needs: { req: required<string>() } },
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: targetNeedsOpt },
  });
  expect(() => asEntry(consumedInStage)).toThrow('does not provide or declare optional target key "opt"');

  // 3. Consuming `opt` on the into edge itself also does NOT satisfy target's optional entry key!
  const consumedOnEdge = space.compose('consumed-on-edge', {
    entry: { req: required<string>(), opt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'edge-consume',
      request: { needs: { req: required<string>(), opt: optional<string>() } },
      into: {
        peer: {
          request: { consumes: ['opt'] },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => {
        const { opt: _, ...rest } = facts;
        return await scope.into.peer(rest);
      },
    }),
    targets: { peer: targetNeedsOpt },
  });
  expect(() => asEntry(consumedOnEdge)).toThrow('does not provide or declare optional target key "opt"');

  // 4. Re-providing `opt` after consumption satisfies target's optional entry key.
  const reProvidesOnEdge = space.compose('re-provide-after-consume', {
    entry: { req: required<string>(), opt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [consumesOptStage],
    ending: space.defineStage({
      name: 'edge-reprovide',
      request: { needs: { req: required<string>() } },
      into: {
        peer: {
          request: { provides: { opt: optional<string>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.peer({ ...facts, opt: 'fresh' }),
    }),
    targets: { peer: targetNeedsOpt },
  });
  expect(() => asEntry(reProvidesOnEdge)).not.toThrow();

  // 5. Missing or consumed REQUIRED target entry key is also rejected across into boundaries.
  const targetNeedsReq = space.compose('target-req', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'target-req-end',
      request: { needs: { req: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const missingReqCaller = space.compose('missing-req-caller', {
    entry: {},
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'missing-req-end',
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts as never),
    }),
    targets: { peer: targetNeedsReq as never },
  });
  expect(() => asEntry(missingReqCaller)).toThrow('does not guarantee "req"');

  const consumesReqStage = space.defineStage({
    name: 'consume-req',
    through: {
      request: { needs: { req: required<string>() }, consumes: ['req'] },
    },
    execute: async (facts, scope) => {
      const { req: _, ...rest } = facts;
      return await scope.next(rest);
    },
  });
  const consumedReqInStage = space.compose('consumed-req-in-stage', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [consumesReqStage],
    ending: space.defineStage({
      name: 'end-after-req-consume',
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts as never),
    }),
    targets: { peer: targetNeedsReq as never },
  });
  expect(() => asEntry(consumedReqInStage)).toThrow('does not guarantee "req"');

  const consumedReqOnEdge = space.compose('consumed-req-on-edge', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'edge-consume-req',
      request: { needs: { req: required<string>() } },
      into: {
        peer: {
          request: { consumes: ['req'] },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => {
        const { req: _, ...rest } = facts;
        return await scope.into.peer(rest as never);
      },
    }),
    targets: { peer: targetNeedsReq as never },
  });
  expect(() => asEntry(consumedReqOnEdge)).toThrow('does not guarantee "req"');
});

it('resolves mutual thunk pipelines across operation target spaces and rejects non-terminating cycles', async () => {
  type RqA = { payload: string; hops: number };
  type RsA = { outcome: string };
  type RqB = { payload: number; hops: number };
  type RsB = { outcome: number };

  const spaceA = defineFacts<RqA, RsA>();
  const spaceB = defineFacts<RqB, RsB>();

  const pipeA: Pipeline<{ readonly payload: string; readonly hops: number }, { readonly outcome: string }> = spaceA.compose('body-a', {
    entry: { payload: required<string>(), hops: required<number>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: spaceA.defineStage({
      name: 'route-a',
      request: { needs: { payload: required<string>(), hops: required<number>() } },
      into: {
        toB: {
          target: spaceB,
          request: { provides: { payload: required<number>(), hops: required<number>() } },
          response: {
            needs: { outcome: required<number>() },
            provides: { outcome: required<string>() },
          },
        },
      },
      return: { provides: { outcome: required<string>() } },
      execute: async (facts, scope) => {
        if (facts.hops <= 0) return { outcome: `A:${facts.payload}` };
        const back = await scope.into.toB({ ...facts, payload: facts.payload.length, hops: facts.hops - 1 });
        return { ...back, outcome: `A(${back.outcome})` };
      },
    }),
    targets: { toB: () => pipeB },
  });

  const pipeB: Pipeline<{ readonly payload: number; readonly hops: number }, { readonly outcome: number }> = spaceB.compose('body-b', {
    entry: { payload: required<number>(), hops: required<number>() },
    exit: { outcome: required<number>() },
    stages: [],
    ending: spaceB.defineStage({
      name: 'route-b',
      request: { needs: { payload: required<number>(), hops: required<number>() } },
      into: {
        toA: {
          target: spaceA,
          request: { provides: { payload: required<string>(), hops: required<number>() } },
          response: {
            needs: { outcome: required<string>() },
            provides: { outcome: required<number>() },
          },
        },
      },
      return: { provides: { outcome: required<number>() } },
      execute: async (facts, scope) => {
        if (facts.hops <= 0) return { outcome: facts.payload * 10 };
        const back = await scope.into.toA({ ...facts, payload: 'x'.repeat(facts.payload), hops: facts.hops - 1 });
        return { ...back, outcome: back.outcome.length };
      },
    }),
    targets: { toA: () => pipeA },
  });

  const entryA = asEntry(pipeA);
  const { host, services } = hostFor({});
  const call = host.run(entryA, { payload: 'hello', hops: 2 }, { services });
  expect(await call).toEqual({ outcome: 'A(7)' });
  host.abort(call).discard();
  host.close();

  // Pure cycle with no terminating return path is rejected at asEntry.
  const cyc1: Pipeline<{ readonly payload: string; readonly hops: number }, { readonly outcome: string }> = spaceA.compose('cyc-1', {
    entry: { payload: required<string>(), hops: required<number>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: spaceA.defineStage({
      name: 'cyc-1-end',
      request: { needs: { payload: required<string>(), hops: required<number>() } },
      into: { peer: { response: { needs: { outcome: required<string>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: () => cyc2 },
  });
  const cyc2: Pipeline<{ readonly payload: string; readonly hops: number }, { readonly outcome: string }> = spaceA.compose('cyc-2', {
    entry: { payload: required<string>(), hops: required<number>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: spaceA.defineStage({
      name: 'cyc-2-end',
      request: { needs: { payload: required<string>(), hops: required<number>() } },
      into: { peer: { response: { needs: { outcome: required<string>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: () => cyc1 },
  });
  expect(() => asEntry(cyc1)).toThrow('has no terminating response path');
});

it('accepts empty and populated homogeneous runtime plugin target maps and rejects incompatible mounted plugins at asEntry', async () => {
  type UpstreamRq = { provider: string; payload: string };
  type UpstreamRs = { outcome: string; usageModelKey: string };
  interface UpstreamSvc { readonly prefix: string }
  interface GatewaySvc extends UpstreamSvc { readonly tag: string }

  const upstreamBase = defineFacts<UpstreamRq, UpstreamRs, UpstreamSvc>();
  const gatewaySpace = upstreamBase.extend<{ traceId: string }, { billed: boolean }, GatewaySvc>();

  const meter = gatewaySpace.defineStage({
    name: 'meter',
    through: {
      response: {
        needs: { outcome: required<string>(), usageModelKey: optional<string>() },
        provides: { billed: required<boolean>() },
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      return { ...back, billed: back.outcome.length > 0 };
    },
  });

  const dispatch = gatewaySpace.defineStage({
    name: 'provider.dispatch',
    request: { needs: { provider: required<string>(), payload: required<string>() } },
    into: {
      target: upstreamBase,
      response: {
        needs: { outcome: required<string>(), usageModelKey: optional<string>() },
      },
    },
    execute: async (facts, scope) => {
      expect(Object.getPrototypeOf(scope.into)).toBeNull();
      expect(scope.into.toString).toBeUndefined();
      const target = scope.into[facts.provider];
      if (!target) throw new Error(`Unknown provider "${facts.provider}"`);
      return await target(facts);
    },
  });

  type UpstreamPlugin = Pipeline<
    { readonly provider: string; readonly payload: string },
    { readonly outcome: string; readonly usageModelKey?: string },
    UpstreamSvc
  >;

  const mountEgress = (plugins: Readonly<Record<string, UpstreamPlugin>>) =>
    asEntry(gatewaySpace.compose('gateway.egress', {
      entry: { provider: required<string>(), payload: required<string>() },
      exit: {
        outcome: required<string>(),
        usageModelKey: optional<string>(),
        billed: required<boolean>(),
      },
      stages: [meter],
      ending: dispatch,
      targets: plugins,
    }));

  // Empty homogeneous plugin map `{}` assembles cleanly even without an in-place return.
  const emptyEntry = mountEgress({});
  const hEmpty = hostFor<GatewaySvc>({ prefix: 'live', tag: 'gw' });
  const emptyCall = hEmpty.host.run(emptyEntry, { provider: 'missing', payload: 'hi' }, { services: hEmpty.services });
  await expect(emptyCall).rejects.toThrow('Unknown provider "missing"');
  hEmpty.host.abort(emptyCall).discard();
  hEmpty.host.close();

  // Populated homogeneous plugin map mounts and executes cleanly.
  const alphaSpace = upstreamBase.extend<{ 'alpha.secret': string }, object>();
  const alphaPlugin: UpstreamPlugin = alphaSpace.compose('plugin.alpha', {
    entry: { payload: required<string>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: alphaSpace.defineStage({
      name: 'alpha.end',
      request: { needs: { payload: required<string>() } },
      return: { provides: { outcome: required<string>() } },
      execute: async ({ payload }, scope) => ({ outcome: `${scope.services.prefix}:alpha:${payload}` }),
    }),
  });

  const betaPlugin: UpstreamPlugin = upstreamBase.compose('plugin.beta', {
    entry: { provider: required<string>(), payload: required<string>() },
    exit: { outcome: required<string>(), usageModelKey: required<string>() },
    stages: [],
    ending: upstreamBase.defineStage({
      name: 'beta.end',
      request: { needs: { provider: required<string>(), payload: required<string>() } },
      return: { provides: { outcome: required<string>(), usageModelKey: required<string>() } },
      execute: async ({ provider, payload }) => ({ outcome: `${provider}:${payload}`, usageModelKey: 'beta-v1' }),
    }),
  });

  const populatedEntry = mountEgress({ alpha: alphaPlugin, beta: betaPlugin });
  const { host, services } = hostFor<GatewaySvc>({ prefix: 'live', tag: 'gw' });
  const call1 = host.run(populatedEntry, { provider: 'alpha', payload: 'hello' }, { services });
  expect(await call1).toEqual({ outcome: 'live:alpha:hello', billed: true });
  host.abort(call1).discard();
  const call2 = host.run(populatedEntry, { provider: 'beta', payload: 'world' }, { services });
  expect(await call2).toEqual({ outcome: 'beta:world', usageModelKey: 'beta-v1', billed: true });
  host.abort(call2).discard();
  host.close();

  // Runtime-incompatible dynamically loaded plugin is rejected synchronously at asEntry.
  const brokenPlugin = alphaSpace.compose('plugin.broken', {
    entry: { payload: required<string>(), 'alpha.secret': optional<string>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: alphaSpace.defineStage({
      name: 'broken.end',
      request: { needs: { payload: required<string>(), 'alpha.secret': optional<string>() } },
      return: { provides: { outcome: required<string>() } },
      execute: async ({ payload }) => ({ outcome: payload }),
    }),
  });
  expect(() => mountEgress({ broken: brokenPlugin as unknown as UpstreamPlugin }))
    .toThrow('does not provide or declare optional target key "alpha.secret"');

  // Mounted plugin missing a required response need is rejected synchronously at asEntry.
  const missingExitPlugin = upstreamBase.compose('plugin.missing-exit', {
    entry: { payload: required<string>() },
    exit: {},
    stages: [],
    ending: upstreamBase.defineStage({
      name: 'missing-exit.end',
      request: { needs: { payload: required<string>() } },
      return: {},
      execute: async () => ({}),
    }),
  });
  expect(() => mountEgress({ missingExit: missingExitPlugin as unknown as UpstreamPlugin }))
    .toThrow('does not guarantee "outcome"');

  // Mounted plugin returning an undeclared extra exit key is rejected synchronously at asEntry.
  const extraExitSpace = upstreamBase.extend<object, { 'plugin.extra': string }>();
  const extraExitPlugin = extraExitSpace.compose('plugin.extra-exit', {
    entry: { payload: required<string>() },
    exit: { outcome: required<string>(), 'plugin.extra': required<string>() },
    stages: [],
    ending: extraExitSpace.defineStage({
      name: 'extra-exit.end',
      request: { needs: { payload: required<string>() } },
      return: { provides: { outcome: required<string>(), 'plugin.extra': required<string>() } },
      execute: async ({ payload }) => ({ outcome: payload, 'plugin.extra': 'leaked' }),
    }),
  });
  expect(() => mountEgress({ alpha: alphaPlugin, beta: betaPlugin, extraExit: extraExitPlugin as unknown as UpstreamPlugin }))
    .toThrow('gateway.egress exit disagrees with the stages on "plugin.extra"');
});
