import { expect, it } from 'vitest';

import { hostFor } from './run-fixture.ts';
import * as pipelineExports from '../src/index.ts';
import { asEntry, defineFacts, optional, required } from '../src/index.ts';
import type { ComposedPipeline, Pipeline } from '../src/index.ts';

it('does not export space-free defineStage or transform', () => {
  expect('defineStage' in pipelineExports).toBe(false);
  expect('transform' in pipelineExports).toBe(false);
});

it('derives entry and exit maps exactly, rejects disagreements, and enforces consumption order and in-place answer coverage', () => {
  type Rq = { a: string; b: number; opt: boolean };
  type Rs = { x: string; y: number };
  const space = defineFacts<Rq, Rs>();

  const stageA = space.defineStage({
    name: 'stage-a',
    through: {
      request: {
        needs: { a: required<string>(), opt: optional<boolean>() },
        provides: { b: required<number>() },
        consumes: ['a'],
      },
      response: {
        needs: { x: required<string>() },
        provides: { y: required<number>() },
      },
    },
    execute: async (facts, scope) => {
      const { a: _, ...rest } = facts;
      const back = await scope.next({ ...rest, b: 1 });
      return { ...back, y: back.x.length };
    },
  });

  const ending = space.defineStage({
    name: 'ending',
    request: { needs: { b: required<number>() } },
    return: { provides: { x: required<string>() } },
    execute: async ({ b }) => ({ x: String(b) }),
  });

  const valid = space.compose('valid', {
    entry: { a: required<string>(), opt: optional<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [stageA],
    ending,
  });
  expect(() => asEntry(valid)).not.toThrow();

  expect(() => space.compose('bad-entry-extra', {
    entry: { a: required<string>(), b: required<number>(), opt: optional<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [stageA],
    ending,
  })).toThrow('entry disagrees with the stages on "b"');

  expect(() => space.compose('bad-entry-req-opt', {
    entry: { a: required<string>(), opt: required<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [stageA],
    ending,
  })).toThrow('entry disagrees with the stages on "opt"');

  expect(() => space.compose('bad-exit', {
    entry: { a: required<string>(), opt: optional<boolean>() },
    exit: { x: required<string>() },
    stages: [stageA],
    ending,
  })).toThrow('exit disagrees with the stages on "y"');

  const needsConsumed = space.defineStage({
    name: 'needs-consumed',
    request: { needs: { a: required<string>(), b: required<number>() } },
    return: { provides: { x: required<string>() } },
    execute: async ({ a }) => ({ x: a }),
  });
  expect(() => space.compose('consumed-then-needed', {
    entry: { a: required<string>(), opt: optional<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [stageA],
    ending: needsConsumed,
  })).toThrow('requires "a" after it was consumed');

  const shortCircuitMissingX = space.defineStage({
    name: 'bad-inplace',
    through: { request: { needs: { b: required<number>() } } },
    return: {},
    execute: async (facts, scope) => await scope.next(facts),
  });
  expect(() => space.compose('inplace-coverage', {
    entry: { a: required<string>(), opt: optional<boolean>() },
    exit: { x: required<string>(), y: required<number>() },
    stages: [stageA, shortCircuitMissingX],
    ending,
  })).toThrow('does not guarantee "x"');
});

it('reuses parent-space stages in extended spaces and allows omitted empty sides', async () => {
  type BaseRq = { a: string };
  type BaseRs = { ok: boolean };
  const base = defineFacts<BaseRq, BaseRs>();
  const child = base.extend<{ extra: number }, { note: string }>();

  const parentStage = base.defineStage({
    name: 'parent-pass',
    through: {
      request: { needs: { a: required<string>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const emptyThrough = child.defineStage({
    name: 'empty-through',
    through: {},
    execute: async (facts, scope) => await scope.next(facts),
  });

  const ending = child.defineStage({
    name: 'child-end',
    request: { needs: { a: required<string>(), extra: required<number>() } },
    return: { provides: { ok: required<boolean>(), note: required<string>() } },
    execute: async ({ a, extra }) => ({ ok: a.length > 0, note: `${a}:${extra}` }),
  });

  const entry = asEntry(child.compose('extended-run', {
    entry: { a: required<string>(), extra: required<number>() },
    exit: { ok: required<boolean>(), note: required<string>() },
    stages: [parentStage, emptyThrough],
    ending,
  }));

  const { host, services } = hostFor({});
  const call = host.run(entry, { a: 'hi', extra: 3 }, { services });
  expect(await call).toEqual({ ok: true, note: 'hi:3' });
  host.abort(call).discard();
  host.close();
});

it('distinguishes single homogeneous into edges from named maps strictly by own data descriptors and rejects undefined edge properties', () => {
  type Rq = { a: string };
  type Rs = { b: number };
  const space = defineFacts<Rq, Rs>();
  const otherSpace = defineFacts<Rq, Rs>();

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

  // Rejects undefined-valued single-edge and named-edge properties.
  expect(() => space.defineStage({
    name: 'undefined-request-single',
    into: { request: undefined } as never,
    execute: async () => ({}) as never,
  })).toThrow(TypeError);
  expect(() => space.defineStage({
    name: 'undefined-response-single',
    into: { response: undefined } as never,
    execute: async () => ({}) as never,
  })).toThrow(TypeError);
  expect(() => space.defineStage({
    name: 'undefined-target-single',
    into: { target: undefined } as never,
    execute: async () => ({}) as never,
  })).toThrow(TypeError);
  expect(() => space.defineStage({
    name: 'undefined-mixed-single',
    into: { request: {}, response: undefined } as never,
    execute: async () => ({}) as never,
  })).toThrow(TypeError);
  expect(() => space.defineStage({
    name: 'undefined-request-named',
    into: { peer: { request: undefined } } as never,
    execute: async () => ({}) as never,
  })).toThrow('request must be a plain side declaration');
  expect(() => space.defineStage({
    name: 'undefined-response-named',
    into: { peer: { response: undefined } } as never,
    execute: async () => ({}) as never,
  })).toThrow('response must be a plain side declaration');
  expect(() => space.defineStage({
    name: 'undefined-target-named',
    into: { peer: { request: {}, target: undefined } } as never,
    execute: async () => ({}) as never,
  })).toThrow('FactSpace');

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
});

it('enforces whole-graph reachability in asEntry across lineages, sibling spaces, two-hop outer passthrough, and cycles', () => {
  type BaseRq = { req: string; sharedOpt: string };
  type BaseRs = { ok: boolean };
  const base = defineFacts<BaseRq, BaseRs>();
  const child = base.extend<{ childOpt: string }, object>();
  const sibA = base.extend<{ conflictOpt: number }, object>();
  const sibB = base.extend<{ conflictOpt: string }, object>();
  const outerSpace = defineFacts<{ req: string; opt: number }, BaseRs>();
  const middleSpace = defineFacts<{ req: string }, BaseRs>();
  const innerSpace = defineFacts<{ req: string; opt: string }, BaseRs>();

  const targetInBase = base.compose('target-base-opt', {
    entry: { req: required<string>(), sharedOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'target-base-end',
      request: { needs: { req: required<string>(), sharedOpt: optional<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  // 1. Unreachable optional target entry key passes without fake `provides: { sharedOpt: optional() }`.
  const callerWithoutOpt = base.compose('caller-no-opt', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'call-without-opt',
      request: { needs: { req: required<string>() } },
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: targetInBase },
  });
  expect(() => asEntry(callerWithoutOpt)).not.toThrow();

  // 2. Consumed optional key (in an earlier stage OR on the into edge) is unreachable -> passes.
  const consumesOpt = outerSpace.defineStage({
    name: 'consume-opt-stage',
    through: {
      request: { needs: { opt: optional<number>() }, consumes: ['opt'] },
    },
    execute: async (facts, scope) => {
      const { opt: _, ...rest } = facts;
      return await scope.next(rest);
    },
  });

  const innerTarget = innerSpace.compose('inner-target', {
    entry: { req: required<string>(), opt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: innerSpace.defineStage({
      name: 'inner-end',
      request: { needs: { req: required<string>(), opt: optional<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const consumedBeforeInto = outerSpace.compose('consumed-before-into', {
    entry: { req: required<string>(), opt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [consumesOpt],
    ending: outerSpace.defineStage({
      name: 'outer-to-inner-after-consume',
      request: { needs: { req: required<string>() } },
      into: { peer: { target: innerSpace, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    // outerSpace carries `opt: number` vs innerSpace's `opt: string`; static compose does not simulate
    // earlier-stage consumption, while runtime `asEntry` verifies `opt` was consumed.
    targets: { peer: innerTarget as never },
  });
  expect(() => asEntry(consumedBeforeInto)).not.toThrow();

  const consumedOnEdge = outerSpace.compose('consumed-on-edge', {
    entry: { req: required<string>(), opt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: outerSpace.defineStage({
      name: 'outer-consume-on-edge',
      request: { needs: { req: required<string>(), opt: optional<number>() } },
      into: {
        peer: {
          target: innerSpace,
          request: { consumes: ['opt'] },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => {
        const { opt: _, ...rest } = facts;
        return await scope.into.peer(rest);
      },
    }),
    targets: { peer: innerTarget },
  });
  expect(() => asEntry(consumedOnEdge)).not.toThrow();

  // 3. Same-space and `.extend()` lineage pass-through of reachable optional key passes.
  const childTarget = child.compose('child-target', {
    entry: { req: required<string>(), sharedOpt: optional<string>(), childOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: child.defineStage({
      name: 'child-target-end',
      request: { needs: { req: required<string>(), sharedOpt: optional<string>(), childOpt: optional<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const parentToChild = base.compose('parent-to-child', {
    entry: { req: required<string>(), sharedOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'parent-to-child-end',
      request: { needs: { req: required<string>(), sharedOpt: optional<string>() } },
      into: { peer: { target: child, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: childTarget },
  });
  expect(() => asEntry(parentToChild)).not.toThrow();

  // 4. Two-hop incompatible outer blind passthrough (`outer -> middle -> inner`):
  //    passes when root does NOT introduce `opt`, and MUST fail when root introduces `opt`
  //    (even after `middle` and `inner` were already resolved and cached by the first `asEntry`!).
  const middle = middleSpace.compose('middle-hop', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: middleSpace.defineStage({
      name: 'middle-to-inner',
      request: { needs: { req: required<string>() } },
      into: { inner: { target: innerSpace, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.inner(facts),
    }),
    targets: { inner: innerTarget },
  });

  const outerClean = outerSpace.compose('outer-clean', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: outerSpace.defineStage({
      name: 'outer-clean-end',
      request: { needs: { req: required<string>() } },
      into: { mid: { target: middleSpace, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.mid(facts),
    }),
    targets: { mid: middle },
  });
  expect(() => asEntry(outerClean)).not.toThrow();

  const outerBlindPassthrough = outerSpace.compose('outer-blind-passthrough', {
    entry: { req: required<string>(), opt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: outerSpace.defineStage({
      name: 'outer-blind-end',
      request: { needs: { req: required<string>(), opt: optional<number>() } },
      into: { mid: { target: middleSpace, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.mid(facts),
    }),
    targets: { mid: middle },
  });
  expect(() => asEntry(outerBlindPassthrough)).toThrow('incompatible fact space');

  // 5. Explicit required re-provide on edge overwrites incompatible outer key -> passes;
  //    explicit OPTIONAL provide on edge when incompatible outer key is STILL reachable -> rejects!
  const outerOptionalOverwrite = outerSpace.compose('outer-opt-overwrite', {
    entry: { req: required<string>(), opt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: outerSpace.defineStage({
      name: 'outer-opt-provide',
      request: { needs: { req: required<string>(), opt: optional<number>() } },
      into: {
        peer: {
          target: innerSpace,
          request: { provides: { opt: optional<string>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.peer({ ...facts, opt: 'fresh' }),
    }),
    targets: { peer: innerTarget as never },
  });
  expect(() => asEntry(outerOptionalOverwrite)).toThrow('incompatible fact space');

  const outerRequiredOverwrite = outerSpace.compose('outer-req-overwrite', {
    entry: { req: required<string>(), opt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: outerSpace.defineStage({
      name: 'outer-req-provide',
      request: { needs: { req: required<string>(), opt: optional<number>() } },
      into: {
        peer: {
          target: innerSpace,
          request: { provides: { opt: required<string>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.peer({ ...facts, opt: 'fresh' }),
    }),
    targets: { peer: innerTarget },
  });
  expect(() => asEntry(outerRequiredOverwrite)).not.toThrow();

  // 6. Sibling spaces sharing a common base reject blind passthrough of sibling-origin keys,
  //    while a key written by a shared-base stage mounted in sibA is allowed into sibB.
  const targetSibB = sibB.compose('target-sib-b', {
    entry: { req: required<string>(), conflictOpt: optional<string>(), sharedOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: sibB.defineStage({
      name: 'sib-b-end',
      request: { needs: { req: required<string>(), conflictOpt: optional<string>(), sharedOpt: optional<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const sibAToSibBConflict = sibA.compose('sib-a-to-b-conflict', {
    entry: { req: required<string>(), conflictOpt: optional<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: sibA.defineStage({
      name: 'sib-a-end',
      request: { needs: { req: required<string>(), conflictOpt: optional<number>() } },
      into: { peer: { target: sibB, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: targetSibB as never },
  });
  expect(() => asEntry(sibAToSibBConflict)).toThrow('incompatible fact space');

  const baseProvidesSharedOpt = base.defineStage({
    name: 'base-provides-shared-opt',
    through: {
      request: { provides: { sharedOpt: optional<string>() } },
    },
    execute: async (facts, scope) => await scope.next({ ...facts, sharedOpt: 'from-base' }),
  });

  const sibAWithBaseStage = sibA.compose('sib-a-base-stage', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [baseProvidesSharedOpt],
    ending: sibA.defineStage({
      name: 'sib-a-to-b-clean',
      request: { needs: { req: required<string>() } },
      into: { peer: { target: sibB, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    // sibA has conflicting `conflictOpt: number` in its space type; never introduced on this path.
    targets: { peer: targetSibB as never },
  });
  expect(() => asEntry(sibAWithBaseStage)).not.toThrow();

  // 6b. Zero-cast 2-hop `sibA -> base -> sibB` where `sibA` provides `conflictOpt: optional<number>()`
  //     on an edge omitting `target:` must stamp `sibA` (not `base`) as writer space and fail at `base -> sibB`.
  const baseRelayToSibB = base.compose('base-relay-to-sib-b', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'base-relay-end',
      request: { needs: { req: required<string>() } },
      into: { peer: { target: sibB, response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts),
    }),
    targets: { peer: targetSibB },
  });
  const sibATwoHopOmittedTarget = sibA.compose('sib-a-two-hop-omitted-target', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: sibA.defineStage({
      name: 'sib-a-provides-without-target',
      request: { needs: { req: required<string>() } },
      into: {
        relay: {
          request: { provides: { conflictOpt: optional<number>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.relay({ ...facts, conflictOpt: 7 }),
    }),
    targets: { relay: baseRelayToSibB },
  });
  expect(() => asEntry(sibATwoHopOmittedTarget)).toThrow('incompatible fact space');

  // 6c. 1-hop `sibA -> sibB` with incompatible edge `request.provides` is rejected both when
  //     omitting `target:` (optional provide typed in sibA) and when specifying `target: sibA` (required provide).
  const sibAOneHopOptProvide = sibA.compose('sib-a-one-hop-opt-provide', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: sibA.defineStage({
      name: 'sib-a-one-hop-opt-end',
      request: { needs: { req: required<string>() } },
      into: {
        peer: {
          request: { provides: { conflictOpt: optional<number>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.peer({ ...facts, conflictOpt: 7 }),
    }),
    targets: { peer: targetSibB as never },
  });
  expect(() => asEntry(sibAOneHopOptProvide)).toThrow('incompatible fact space');

  const sibAOneHopReqTargetProvide = sibA.compose('sib-a-one-hop-req-target-provide', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: sibA.defineStage({
      name: 'sib-a-one-hop-req-end',
      request: { needs: { req: required<string>() } },
      into: {
        peer: {
          target: sibA,
          request: { provides: { conflictOpt: required<number>() } },
          response: { needs: { ok: required<boolean>() } },
        },
      },
      execute: async (facts, scope) => await scope.into.peer({ ...facts, conflictOpt: 7 }),
    }),
    targets: { peer: targetSibB as never },
  });
  expect(() => asEntry(sibAOneHopReqTargetProvide)).toThrow('incompatible fact space');

  // 7. Mutual thunk cycle: key originating in spaceA passing untouched through spaceB back to spaceA passes,
  //    while spaceB introducing a conflicting optional key into spaceA fails.
  const cycSpaceA = defineFacts<{ req: string; wsOpt: string }, BaseRs>();
  const cycSpaceB = defineFacts<{ req: string }, BaseRs>();
  const cycSpaceBConflict = defineFacts<{ req: string; wsOpt: number }, BaseRs>();

  const cycGoodA: ComposedPipeline<{ readonly req: string; readonly wsOpt?: string }, { readonly ok: boolean }> = cycSpaceA.compose('cyc-good-a', {
    entry: { req: required<string>(), wsOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: cycSpaceA.defineStage({
      name: 'cyc-good-a-end',
      request: { needs: { req: required<string>(), wsOpt: optional<string>() } },
      into: { toB: { target: cycSpaceB, response: { needs: { ok: required<boolean>() } } } },
      return: { provides: { ok: required<boolean>() } },
      execute: async (facts, scope) => await scope.into.toB(facts),
    }),
    targets: { toB: () => cycGoodB },
  });
  const cycGoodB: Pipeline<{ readonly req: string }, { readonly ok: boolean }> = cycSpaceB.compose('cyc-good-b', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: cycSpaceB.defineStage({
      name: 'cyc-good-b-end',
      request: { needs: { req: required<string>() } },
      into: { toA: { target: cycSpaceA, response: { needs: { ok: required<boolean>() } } } },
      return: { provides: { ok: required<boolean>() } },
      execute: async (facts, scope) => await scope.into.toA(facts),
    }),
    targets: { toA: () => cycGoodA },
  });
  expect(() => asEntry(cycGoodA)).not.toThrow();

  const cycBadA: ComposedPipeline<{ readonly req: string; readonly wsOpt?: string }, { readonly ok: boolean }> = cycSpaceA.compose('cyc-bad-a', {
    entry: { req: required<string>(), wsOpt: optional<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: cycSpaceA.defineStage({
      name: 'cyc-bad-a-end',
      request: { needs: { req: required<string>(), wsOpt: optional<string>() } },
      into: { toB: { target: cycSpaceBConflict, response: { needs: { ok: required<boolean>() } } } },
      return: { provides: { ok: required<boolean>() } },
      execute: async (facts, scope) => await scope.into.toB(facts),
    }),
    targets: { toB: () => cycBadB },
  });
  const cycBadB: Pipeline<{ readonly req: string }, { readonly ok: boolean }> = cycSpaceBConflict.compose('cyc-bad-b', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [
      cycSpaceBConflict.defineStage({
        name: 'inject-bad-ws-opt',
        through: { request: { provides: { wsOpt: optional<number>() } } },
        execute: async (facts, scope) => await scope.next({ ...facts, wsOpt: 42 }),
      }),
    ],
    ending: cycSpaceBConflict.defineStage({
      name: 'cyc-bad-b-end',
      request: { needs: { req: required<string>() } },
      into: { toA: { target: cycSpaceA, response: { needs: { ok: required<boolean>() } } } },
      return: { provides: { ok: required<boolean>() } },
      execute: async (facts, scope) => await scope.into.toA(facts),
    }),
    targets: { toA: (() => cycBadA) as never },
  });
  expect(() => asEntry(cycBadA)).toThrow('incompatible fact space');

  // 8. Missing or consumed REQUIRED target entry key is still rejected across into boundaries.
  const targetNeedsReq = base.compose('target-req', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'target-req-end',
      request: { needs: { req: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const missingReqCaller = base.compose('missing-req-caller', {
    entry: {},
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
      name: 'missing-req-end',
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts as never),
    }),
    targets: { peer: targetNeedsReq as never },
  });
  expect(() => asEntry(missingReqCaller)).toThrow('does not guarantee "req"');

  const consumesReqStage = base.defineStage({
    name: 'consume-req',
    through: {
      request: { needs: { req: required<string>() }, consumes: ['req'] },
    },
    execute: async (facts, scope) => {
      const { req: _, ...rest } = facts;
      return await scope.next(rest);
    },
  });
  const consumedReqInStage = base.compose('consumed-req-in-stage', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [consumesReqStage],
    ending: base.defineStage({
      name: 'end-after-req-consume',
      into: { peer: { response: { needs: { ok: required<boolean>() } } } },
      execute: async (facts, scope) => await scope.into.peer(facts as never),
    }),
    targets: { peer: targetNeedsReq as never },
  });
  expect(() => asEntry(consumedReqInStage)).toThrow('does not guarantee "req"');

  const consumedReqOnEdge = base.compose('consumed-req-on-edge', {
    entry: { req: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: base.defineStage({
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

  const pipeA: ComposedPipeline<{ readonly payload: string; readonly hops: number }, { readonly outcome: string }> = spaceA.compose('body-a', {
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

  const cyc1: ComposedPipeline<{ readonly payload: string; readonly hops: number }, { readonly outcome: string }> = spaceA.compose('cyc-1', {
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

  const emptyEntry = mountEgress({});
  const hEmpty = hostFor<GatewaySvc>({ prefix: 'live', tag: 'gw' });
  const emptyCall = hEmpty.host.run(emptyEntry, { provider: 'missing', payload: 'hi' }, { services: hEmpty.services });
  await expect(emptyCall).rejects.toThrow('Unknown provider "missing"');
  hEmpty.host.abort(emptyCall).discard();
  hEmpty.host.close();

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

  // Mounted plugin requiring an unprovided key is rejected synchronously at asEntry.
  const brokenReqPlugin = alphaSpace.compose('plugin.broken-req', {
    entry: { payload: required<string>(), 'alpha.secret': required<string>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: alphaSpace.defineStage({
      name: 'broken-req.end',
      request: { needs: { payload: required<string>(), 'alpha.secret': required<string>() } },
      return: { provides: { outcome: required<string>() } },
      execute: async ({ payload }) => ({ outcome: payload }),
    }),
  });
  expect(() => mountEgress({ broken: brokenReqPlugin as unknown as UpstreamPlugin }))
    .toThrow('does not guarantee "alpha.secret"');

  // Mounted plugin declaring an optional sibling key reachable from gatewaySpace is rejected synchronously at asEntry.
  const siblingConflictPlugin = upstreamBase.extend<{ traceId: number }, object>().compose('plugin.sibling-opt', {
    entry: { payload: required<string>(), traceId: optional<number>() },
    exit: { outcome: required<string>() },
    stages: [],
    ending: upstreamBase.extend<{ traceId: number }, object>().defineStage({
      name: 'sibling-opt.end',
      request: { needs: { payload: required<string>(), traceId: optional<number>() } },
      return: { provides: { outcome: required<string>() } },
      execute: async ({ payload }) => ({ outcome: payload }),
    }),
  });
  const gatewayWithTrace = gatewaySpace.compose('gateway.with-trace', {
    entry: { provider: required<string>(), payload: required<string>(), traceId: optional<string>() },
    exit: { outcome: required<string>(), usageModelKey: optional<string>(), billed: required<boolean>() },
    stages: [
      gatewaySpace.defineStage({
        name: 'needs-trace',
        through: { request: { needs: { traceId: optional<string>() } } },
        execute: async (facts, scope) => await scope.next(facts),
      }),
      meter,
    ],
    ending: dispatch,
    targets: { beta: betaPlugin, bad: siblingConflictPlugin as unknown as UpstreamPlugin },
  });
  expect(() => asEntry(gatewayWithTrace)).toThrow('incompatible fact space');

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
