import { describe, expect, it } from 'vitest';

import {
  compile,
  createHostScope,
  defineSpace,
  dynamic,
  ok,
  optional,
  required,
} from '../src/index.ts';
import type {
  CompiledPipeline,
  PickSpec,
  Pipeline,
  Stage,
  Stream,
  Tail,
} from '../src/index.ts';

describe('Floway pipeline static typing, composition, and whole-graph compilation', () => {
  it('enforces marker derivation, exact key checks in defineStage/compose, variance, non-widening CompiledPipeline, and parent-space stage reuse', async () => {
    interface BaseReq {
      base: string;
      opt?: number;
      flag: number;
    }
    interface BaseRes {
      out: string;
      extra: number;
    }
    interface BaseServices {
      baseSvc: string;
    }
    interface ExtServices extends BaseServices {
      extSvc: number;
    }

    // Marker derivation under exactOptionalPropertyTypes.
    type Derived = PickSpec<{ a: string; b: number; c: string | undefined }, {
      a: typeof required;
      b: typeof optional;
      c: typeof optional;
    }>;
    const validDerived: Derived = { a: 'ok' };
    const validDerivedWithOpt: Derived = { a: 'ok', b: 1, c: undefined };
    expect(validDerived.a).toBe('ok');
    expect(validDerivedWithOpt.b).toBe(1);

    // @ts-expect-error missing required key `a`
    const _missingReq: Derived = { b: 1 };
    // @ts-expect-error explicit undefined is disallowed for non-undefined optional property `b`
    const _badUndefined: Derived = { a: 'ok', b: undefined };
    void _missingReq;
    void _badUndefined;

    // Variance checks for Pipeline<in I, out O, in S> and sound CompiledPipeline<I, O, S>.
    const narrowPipe = {} as Pipeline<{ a: string }, { out: string; extra: number }, BaseServices>;
    const widenedInputPipe: Pipeline<{ a: string; b: number }, { out: string }, ExtServices> = narrowPipe;
    void widenedInputPipe;

    // @ts-expect-error cannot narrow Pipeline input contravariantly
    const _badNarrowIn: Pipeline<{ a: string }, { out: string }, BaseServices> = {} as Pipeline<{ a: string; b: number }, { out: string }, BaseServices>;
    // @ts-expect-error cannot widen Pipeline output covariantly
    const _badWidenOut: Pipeline<{ a: string }, { out: string; extra: number }, BaseServices> = {} as Pipeline<{ a: string }, { out: string }, BaseServices>;
    // @ts-expect-error cannot narrow Pipeline services contravariantly
    const _badNarrowSvc: Pipeline<{ a: string }, { out: string }, BaseServices> = {} as Pipeline<{ a: string }, { out: string }, ExtServices>;
    void _badNarrowIn;
    void _badWidenOut;
    void _badNarrowSvc;

    const checkedCompiled = {} as CompiledPipeline<{ a: string }, { out: string; extra: number }, BaseServices>;
    const covOutCompiled: CompiledPipeline<{ a: string }, { out: string }, ExtServices> = checkedCompiled;
    void covOutCompiled;

    // @ts-expect-error CompiledPipeline is invariant in I and blocks widening to sneak undeclared keys
    const _badWidenCompiled: CompiledPipeline<{ a: string; undeclared: number }, { out: string }, BaseServices> = checkedCompiled;
    // @ts-expect-error CompiledPipeline is invariant in I and blocks narrowing to omit required keys
    const _badNarrowCompiled: CompiledPipeline<Record<never, never>, { out: string }, BaseServices> = checkedCompiled;
    void _badWidenCompiled;
    void _badNarrowCompiled;

    // Parent-space stage reuse into extended space.
    const baseSpace = defineSpace<BaseReq, BaseRes, BaseServices>();
    const extSpace = baseSpace.extend<{ added: boolean }, { extOut: boolean }, ExtServices>();

    // ExactKeySpec rejects typo keys across defineStage and compose, and Stage vs Tail are disjoint.
    const _typoChecks = (): void => {
      baseSpace.defineStage({
        name: 'typo-through',
        // @ts-expect-error `typoProv` is not in BaseReq
        through: { request: { provides: { typoProv: required } } },
        execute: async () => ({} as never),
      });
      baseSpace.defineStage({
        name: 'typo-need',
        // @ts-expect-error `typoNeed` is not in BaseReq
        needs: { typoNeed: required },
        returns: { out: required },
        execute: async () => ({} as never),
      });
      baseSpace.defineStage({
        name: 'typo-tail',
        needs: { base: required },
        // @ts-expect-error `typoOut` is not in BaseRes
        returns: { typoOut: required },
        execute: async () => ({} as never),
      });
      const validTail: Tail<BaseReq, BaseRes, BaseServices> = baseSpace.defineStage({
        name: 'valid-tail',
        needs: { base: required },
        returns: { out: required },
        execute: async facts => ({ out: facts.base }),
      });
      baseSpace.compose('typo-entry', {
        // @ts-expect-error `typoEntry` is not in BaseReq
        entry: { base: required, typoEntry: optional },
        exit: { out: required },
        tail: validTail,
      });
      baseSpace.compose('typo-exit', {
        entry: { base: required },
        // @ts-expect-error `typoExit` is not in BaseRes
        exit: { out: required, typoExit: optional },
        tail: validTail,
      });
    };
    void _typoChecks;

    const baseStage: Stage<BaseReq, BaseRes, BaseServices> = baseSpace.defineStage({
      name: 'base-tagger',
      needs: { base: required, flag: optional },
      through: {
        request: { provides: { base: required } },
        response: { needs: { out: required }, provides: { out: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next({ ...facts, base: `${facts.base}:${scope.services.baseSvc}` });
        return { ...res, out: `${res.out}!` };
      },
    });

    // @ts-expect-error extended-space stage cannot compose into parent space
    const _badReverseStage: Stage<BaseReq, BaseRes, BaseServices> = extSpace.defineStage({
      name: 'ext-only',
      needs: { added: required },
      through: {},
      execute: async (facts, scope) => await scope.next(facts),
    });
    void _badReverseStage;

    const extTail = extSpace.defineStage({
      name: 'ext-end',
      needs: { base: required, added: required },
      returns: { out: required, extOut: required },
      execute: async (facts, scope) => ({
        out: `${facts.base}:${scope.services.extSvc}`,
        extOut: facts.added,
      }),
    });

    const extCompiled = compile(extSpace.compose('ext-demo', {
      entry: { base: required, added: required },
      exit: { out: required, extOut: required },
      stages: [baseStage],
      tail: extTail,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(extCompiled, { base: 'hi', added: true }, { services: { baseSvc: 'B', extSvc: 7 } });
    const answer = await call;
    host.cancel(call);
    host.close();

    expect(answer).toEqual({ out: 'hi:B:7!', extOut: true });
  });

  it('validates pipeline name structurally at compose time and checks consumption order, required needs, in-place returns, and unified optional exit keys at compile time', () => {
    const space = defineSpace<
      { raw: string; parsed: number; headers: string; optHint: string },
      { http: number; outcome: string; usageModelKey: string; temp: number }
    >();

    const consumeRaw = space.defineStage({
      name: 'consume-raw',
      needs: { raw: required },
      through: {
        request: { provides: { parsed: required }, consumes: ['raw'] },
      },
      execute: async (facts, scope) => {
        const { raw, ...rest } = facts;
        return await scope.next({ ...rest, parsed: raw.length });
      },
    });

    const readRawAgain = space.defineStage({
      name: 'read-raw-again',
      needs: { raw: optional },
      returns: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });

    const reprovideRaw = space.defineStage({
      name: 'reprovide-raw',
      needs: { parsed: required },
      through: {
        request: { provides: { raw: required } },
      },
      execute: async (facts, scope) => await scope.next({ ...facts, raw: String(facts.parsed) }),
    });

    // Empty pipeline name rejected structurally at compose.
    expect(() => space.compose('   ', {
      entry: {},
      exit: { http: required, outcome: required },
      tail: readRawAgain,
    })).toThrow(/non-empty pipeline name/);

    // Consumed key needed again without re-providing -> throws synchronously at compile, citing pipeline name.
    expect(() => compile(space.compose('bad-consume-order', {
      entry: { raw: required },
      exit: { http: required, outcome: required },
      stages: [consumeRaw],
      tail: readRawAgain,
    }))).toThrow(/Pipeline "bad-consume-order".*consumed and not re-provided/);

    // Re-provided before later need -> succeeds.
    expect(() => compile(space.compose('reprovided', {
      entry: { raw: required },
      exit: { http: required, outcome: required },
      stages: [consumeRaw, reprovideRaw],
      tail: readRawAgain,
    }))).not.toThrow();

    // Missing required key in entry -> throws synchronously at compile.
    const needsParsed = space.defineStage({
      name: 'needs-parsed',
      needs: { parsed: required },
      returns: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => compile(space.compose('missing-parsed', {
      entry: { raw: required },
      exit: { http: required, outcome: required },
      tail: needsParsed,
    }))).toThrow(/Pipeline "missing-parsed".*requires request key "parsed"/);

    // Unified provider pattern: entry declares unused required headers, exit declares optional usageModelKey omitted by tail & returns arm.
    const authRetry = space.defineStage({
      name: 'auth-retry',
      needs: { parsed: required, optHint: optional },
      through: {},
      returns: { http: required, outcome: required },
      execute: async (facts, scope) => await scope.next(facts),
    });
    expect(() => compile(space.compose('unified-provider', {
      entry: { headers: required, parsed: required },
      exit: { http: required, outcome: required, usageModelKey: optional },
      stages: [authRetry],
      tail: needsParsed,
    }))).not.toThrow();

    // In-place return failing to cover a surrounding stage's required response key -> throws synchronously at compile.
    const outerNeedsTemp = space.defineStage({
      name: 'outer-needs-temp',
      through: {
        response: { needs: { temp: required }, consumes: ['temp'] },
      },
      execute: async (facts, scope) => {
        const { temp: _t, ...rest } = await scope.next(facts);
        return rest;
      },
    });
    const innerMissingTemp = space.defineStage({
      name: 'inner-missing-temp',
      through: {},
      returns: { http: required, outcome: required },
      execute: async (facts, scope) => await scope.next(facts),
    });
    const tailWithTemp = space.defineStage({
      name: 'tail-with-temp',
      returns: { http: required, outcome: required, temp: required },
      execute: async () => ({ http: 200, outcome: 'ok', temp: 1 }),
    });
    expect(() => compile(space.compose('missing-temp-arm', {
      entry: {},
      exit: { http: required, outcome: required },
      stages: [outerNeedsTemp, innerMissingTemp],
      tail: tailWithTemp,
    }))).toThrow(/Pipeline "missing-temp-arm".*requires response key "temp"/);

    // Undeclared response key escaping to exit -> throws synchronously at compile.
    expect(() => compile(space.compose('escaping-temp', {
      entry: {},
      exit: { http: required, outcome: required },
      tail: tailWithTemp,
    }))).toThrow(/Pipeline "escaping-temp".*undeclared exit key "temp"/);
  });

  it('supports mutually recursive thunk into targets and homogeneous dynamic(edge) maps including {}', async () => {
    const space = defineSpace<{ hops: number; provider: string }, { result: string }>();

    const finish = space.defineStage({
      name: 'finish',
      needs: { hops: required },
      returns: { result: required },
      execute: async facts => ({ result: `done:${facts.hops}` }),
    });

    const bounceA = space.defineStage({
      name: 'bounce-a',
      needs: { hops: required },
      into: {
        toB: { request: { provides: { hops: required } }, response: { needs: { result: required } } },
        done: { response: { needs: { result: required } } },
      },
      execute: async (facts, scope) => {
        if (facts.hops <= 0) return await scope.into.done(facts);
        return await scope.into.toB({ ...facts, hops: facts.hops - 1 });
      },
    });

    const bounceB = space.defineStage({
      name: 'bounce-b',
      needs: { hops: required },
      into: {
        toA: { request: { provides: { hops: required } }, response: { needs: { result: required } } },
      },
      execute: async (facts, scope) => await scope.into.toA({ ...facts, hops: facts.hops - 1 }),
    });

    const finishPipe = space.compose('finish', {
      entry: { hops: required },
      exit: { result: required },
      tail: finish,
    });

    const pipeA: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose('pipe-a', {
      entry: { hops: required },
      exit: { result: required },
      tail: bounceA,
      targets: { toB: () => pipeB, done: finishPipe },
    });

    const pipeB: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose('pipe-b', {
      entry: { hops: required },
      exit: { result: required },
      tail: bounceB,
      targets: { toA: () => pipeA },
    });

    const mutualCompiled = compile(pipeA);
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(mutualCompiled, { hops: 4 }, { services: {} });
    expect(await call).toEqual({ result: 'done:0' });
    host.cancel(call);

    // Dynamic homogeneous map (both populated and empty `{}`).
    const router = space.defineStage({
      name: 'dynamic-router',
      needs: { provider: required, hops: required },
      returns: { result: required },
      into: dynamic({
        request: { consumes: ['provider'] },
        response: { needs: { result: required } },
      }),
      execute: async (facts, scope) => {
        const target = scope.into[facts.provider];
        if (target === undefined) return { result: `missing:${facts.provider}` };
        const { provider: _p, ...rest } = facts;
        return await target(rest);
      },
    });

    const emptyCompiled = compile(space.compose('dynamic-empty', {
      entry: { provider: required, hops: required },
      exit: { result: required },
      tail: router,
      targets: {},
    }));
    const populatedCompiled = compile(space.compose('dynamic-populated', {
      entry: { provider: required, hops: required },
      exit: { result: required },
      tail: router,
      targets: { alpha: finishPipe },
    }));

    const callEmpty = host.run(emptyCompiled, { provider: 'alpha', hops: 2 }, { services: {} });
    expect(await callEmpty).toEqual({ result: 'missing:alpha' });
    host.cancel(callEmpty);

    const callPopulated = host.run(populatedCompiled, { provider: 'alpha', hops: 2 }, { services: {} });
    expect(await callPopulated).toEqual({ result: 'done:2' });
    host.cancel(callPopulated);
    host.close();
  });

  it('propagates opaqueOuterKeys across into boundaries, rejecting both target optional entry collisions and internal stage optional needs', () => {
    const space = defineSpace<{ x: number; shadow: string }, { ok: boolean }>();

    const leafWithOptionalShadow = space.compose('leaf-opt-shadow', {
      entry: { x: required, shadow: optional },
      exit: { ok: required },
      tail: space.defineStage({
        name: 'leaf',
        needs: { x: required, shadow: optional },
        returns: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });

    const forward = space.defineStage({
      name: 'forward',
      needs: { x: required },
      into: { next: { response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.next(facts),
    });

    // Target optional entry collision.
    const middleUnchanged = space.compose('middle-unchanged', {
      entry: { x: required },
      exit: { ok: required },
      tail: forward,
      targets: { next: leafWithOptionalShadow },
    });
    expect(() => compile(space.compose('outer-entry-collision', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: forward,
      targets: { next: middleUnchanged },
    }))).toThrow(/collides with an opaque outer key/);

    // Internal stage optional need inside a linked target assembly (entry omits `shadow`, stage reads `shadow: optional`) -> rejected.
    const sneakyInternalReader = space.compose('sneaky-reader-pipe', {
      entry: { x: required },
      exit: { ok: required },
      tail: space.defineStage({
        name: 'sneaky-reader',
        needs: { x: required, shadow: optional },
        returns: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });
    expect(() => compile(space.compose('outer-sneaky', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: forward,
      targets: { next: sneakyInternalReader },
    }))).toThrow(/declares optional request need "shadow", which collides with an opaque outer key/);

    // Optional provides retains `shadow` in opaqueOuterKeys -> still rejected.
    const optionalProvidesShadow = space.defineStage({
      name: 'opt-provides-shadow',
      through: { request: { provides: { shadow: optional } } },
      execute: async (facts, scope) => await scope.next(facts),
    });
    expect(() => compile(space.compose('outer-opt-provides', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: forward,
      targets: {
        next: space.compose('inner-opt-provides', {
          entry: { x: required },
          exit: { ok: required },
          stages: [optionalProvidesShadow],
          tail: forward,
          targets: { next: leafWithOptionalShadow },
        }),
      },
    }))).toThrow(/collides with an opaque outer key/);

    // Required provides clears `shadow` from opaqueOuterKeys -> accepted.
    const requiredProvidesShadow = space.defineStage({
      name: 'req-provides-shadow',
      through: { request: { provides: { shadow: required } } },
      execute: async (facts, scope) => await scope.next({ ...facts, shadow: 'clean' }),
    });
    expect(() => compile(space.compose('outer-req-provides', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: forward,
      targets: {
        next: space.compose('inner-req-provides', {
          entry: { x: required },
          exit: { ok: required },
          stages: [requiredProvidesShadow],
          tail: forward,
          targets: { next: leafWithOptionalShadow },
        }),
      },
    }))).not.toThrow();

    // Consumes clears `shadow` from opaqueOuterKeys -> accepted.
    const consumeShadowEdge = space.defineStage({
      name: 'consume-shadow-edge',
      needs: { x: required },
      into: { next: { request: { consumes: ['shadow'] }, response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.next(facts),
    });
    expect(() => compile(space.compose('outer-consumes', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: forward,
      targets: {
        next: space.compose('inner-consumes', {
          entry: { x: required },
          exit: { ok: required },
          tail: consumeShadowEdge,
          targets: { next: leafWithOptionalShadow },
        }),
      },
    }))).not.toThrow();
  });

  it('forwards caller-space StreamExtractors across cross-space into without type-collision corruption in both passing and leak paths', async () => {
    interface CallerCarrier {
      readonly callerStream: Stream<string, never>;
    }
    interface TargetCarrier {
      readonly targetStream: Stream<number, never>;
    }

    let callerExtractorCalls = 0;
    let targetReqExtractorCalls = 0;
    let targetResExtractorCalls = 0;

    const baseCaller = defineSpace<
      { passCarrier: CallerCarrier; payload: { aStream: Stream<string, never> } },
      { outcome: string }
    >({
      streams: {
        request: {
          passCarrier: v => {
            callerExtractorCalls += 1;
            return v.callerStream;
          },
          payload: v => v.aStream,
        },
      },
    });

    // Inherit extractors via .extend() shallow merge.
    const callerSpace = baseCaller.extend<{ extra: number }>({});

    // Target space reuses BOTH key names `passCarrier` and `payload` with completely different shapes.
    const targetSpace = defineSpace<
      { passCarrier: TargetCarrier; payload: { plainText: string } },
      { outcome: { text: string }; targetResCarrier: TargetCarrier }
    >({
      streams: {
        request: {
          passCarrier: v => {
            targetReqExtractorCalls += 1;
            return v.targetStream;
          },
        },
        response: {
          targetResCarrier: v => {
            targetResExtractorCalls += 1;
            return v.targetStream;
          },
        },
      },
    });

    // (a) Passing path: target produces `targetResCarrier.targetStream` which crosses back through `into` to caller and is discarded by caller's `cancel(subCall)`.
    let drainedPassingTargetStream = false;
    let drainedPayloadStream = false;
    let reachedPostSubCallDiscard = false;

    const targetPassingPipe = targetSpace.compose('target-passing-pipe', {
      entry: { payload: required },
      exit: { outcome: required, targetResCarrier: required },
      tail: targetSpace.defineStage({
        name: 'target-passing',
        needs: { payload: required },
        returns: { outcome: required, targetResCarrier: required },
        execute: async (facts, scope) => ({
          outcome: { text: facts.payload.plainText.toUpperCase() },
          targetResCarrier: {
            targetStream: scope.createStream(async function* () {
              try { yield ok(99); } finally { drainedPassingTargetStream = true; }
            }),
          },
        }),
      }),
    });

    const passingBridge = callerSpace.defineStage({
      name: 'passing-bridge',
      needs: { payload: required, extra: required },
      into: {
        toTarget: {
          space: targetSpace,
          request: { consumes: ['payload', 'extra'], provides: { payload: required } },
          response: { needs: { outcome: required }, consumes: ['outcome'], provides: { outcome: required } },
        },
      },
      execute: async (facts, scope) => {
        const { payload, extra, ...rest } = facts;
        scope.discard(payload.aStream);
        const res = await scope.into.toTarget({ ...rest, payload: { plainText: `converted-${extra}` } });
        const { outcome, ...resRest } = res;
        return { ...resRest, outcome: outcome.text };
      },
    });

    const callerWithTargetRes = callerSpace.extend<Record<never, never>, { targetResCarrier: TargetCarrier }>();
    const passingCompiled = compile(callerWithTargetRes.compose('passing-outer', {
      entry: { payload: required, extra: required },
      exit: { outcome: required, targetResCarrier: required },
      tail: passingBridge,
      targets: { toTarget: targetPassingPipe },
    }));

    const runnerSpace = defineSpace<Record<never, never>, { text: string }>();
    const runnerCompiled = compile(runnerSpace.compose('runner-passing', {
      entry: {},
      exit: { text: required },
      tail: runnerSpace.defineStage({
        name: 'runner-passing',
        returns: { text: required },
        execute: async (_facts, scope) => {
          const payloadStream = scope.createStream(async function* () {
            try { yield ok('payload'); } finally { drainedPayloadStream = true; }
          });
          const subCall = scope.run(passingCompiled, { payload: { aStream: payloadStream }, extra: 5 }, { services: {} });
          const subRes = await subCall;
          // Must discover `targetResCarrier.targetStream` via preserved target response extractor and discard cleanly!
          scope.cancel(subCall);
          reachedPostSubCallDiscard = true;
          return { text: subRes.outcome };
        },
      }),
    }));

    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); }, assertions: true });
    const c1 = host1.run(runnerCompiled, {}, { services: {} });
    expect(await c1).toEqual({ text: 'CONVERTED-5' });
    host1.cancel(c1);
    host1.close();
    await Promise.allSettled(bg1);

    expect(reachedPostSubCallDiscard).toBe(true);
    expect(drainedPayloadStream).toBe(true);
    expect(drainedPassingTargetStream).toBe(true);
    expect(targetResExtractorCalls).toBeGreaterThan(0);

    // (b) Unconsumed caller-space request composite stream forwarded across cross-space `into` without colliding with target's `passCarrier` extractor.
    let drainedPassStream = false;
    const leakCompiled = compile(callerWithTargetRes.compose('leak-outer', {
      entry: { passCarrier: required, payload: required, extra: required },
      exit: { outcome: required, targetResCarrier: required },
      tail: passingBridge,
      targets: { toTarget: targetPassingPipe },
    }));

    const leakRunnerCompiled = compile(runnerSpace.compose('runner-leak', {
      entry: {},
      exit: { text: required },
      tail: runnerSpace.defineStage({
        name: 'runner-leak',
        returns: { text: required },
        execute: async (_facts, scope) => {
          const passStream = scope.createStream(async function* () {
            try { yield ok('pass'); } finally { drainedPassStream = true; }
          });
          const payloadStream = scope.createStream(async function* () { yield ok('p'); });
          const sub = scope.run(
            leakCompiled,
            { passCarrier: { callerStream: passStream }, payload: { aStream: payloadStream }, extra: 1 },
            { services: {} },
          );
          try {
            await sub;
          } finally {
            scope.cancel(sub);
          }
          return { text: 'unreachable' };
        },
      }),
    }));

    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); }, assertions: true });
    const c2 = host2.run(leakRunnerCompiled, {}, { services: {} });
    await expect(c2).rejects.toThrow(/unfulfilled stream custody/);
    host2.cancel(c2);
    host2.close();
    await Promise.allSettled(bg2);

    expect(callerExtractorCalls).toBeGreaterThan(0);
    expect(targetReqExtractorCalls).toBe(0);
    expect(drainedPassStream).toBe(true);

    // Static cross-space into validation: target-side keys must belong to targetSpace, caller-side keys to callerSpace.
    const _badTargetKey = (): void => {
      callerSpace.defineStage({
        name: 'bad-cross-space',
        needs: { payload: required },
        // @ts-expect-error `extra` belongs to callerSpace, not targetSpace
        into: {
          toTarget: {
            space: targetSpace,
            request: { provides: { extra: required } },
            response: { needs: { outcome: required } },
          },
        },
        execute: async () => ({} as never),
      });
    };
    void _badTargetKey;

    // Static bidirectional cross-space into soundness: colliding pass-through request or response types fail at compose time.
    const _crossSpaceSoundness = (): void => {
      const leftSpace = defineSpace<{ x: string; shadow: number }, { ok: boolean; extra: string }>();
      const rightSpace = defineSpace<{ x: string; shadow: string }, { ok: boolean; extra: number; foreign: boolean }>();

      const bridge = leftSpace.defineStage({
        name: 'soundness-bridge',
        needs: { x: required },
        into: {
          go: {
            space: rightSpace,
            response: { needs: { ok: required } },
          },
        },
        execute: async (facts, scope) => await scope.into.go(facts),
      });

      const rightReqRequiredShadow = rightSpace.compose('right-req', {
        entry: { x: required, shadow: required },
        exit: { ok: required },
        tail: rightSpace.defineStage({
          name: 'right-req-shadow',
          needs: { x: required, shadow: required },
          returns: { ok: required },
          execute: async () => ({ ok: true }),
        }),
      });

      const rightReqOptionalShadow = rightSpace.compose('right-opt', {
        entry: { x: required, shadow: optional },
        exit: { ok: required },
        tail: rightSpace.defineStage({
          name: 'right-opt-shadow',
          needs: { x: required, shadow: optional },
          returns: { ok: required },
          execute: async () => ({ ok: true }),
        }),
      });

      const rightResCollidingExtra = rightSpace.compose('right-extra', {
        entry: { x: required },
        exit: { ok: required, extra: required },
        tail: rightSpace.defineStage({
          name: 'right-res-extra',
          needs: { x: required },
          returns: { ok: required, extra: required },
          execute: async () => ({ ok: true, extra: 42 }),
        }),
      });

      const rightResForeignKey = rightSpace.compose('right-foreign', {
        entry: { x: required },
        exit: { ok: required, foreign: required },
        tail: rightSpace.defineStage({
          name: 'right-res-foreign',
          needs: { x: required },
          returns: { ok: required, foreign: required },
          execute: async () => ({ ok: true, foreign: true }),
        }),
      });

      leftSpace.compose('left-req-collision', {
        entry: { x: required, shadow: required },
        exit: { ok: required },
        tail: bridge,
        // @ts-expect-error caller `shadow: number` is incompatible with target required `shadow: string`
        targets: { go: rightReqRequiredShadow },
      });

      leftSpace.compose('left-opt-collision', {
        entry: { x: required, shadow: required },
        exit: { ok: required },
        tail: bridge,
        // @ts-expect-error caller `shadow: number` is incompatible with target optional `shadow?: string`
        targets: { go: rightReqOptionalShadow },
      });

      leftSpace.compose('left-res-collision', {
        entry: { x: required },
        exit: { ok: required, extra: required },
        tail: bridge,
        // @ts-expect-error target response `extra: number` is incompatible with caller `extra: string`
        targets: { go: rightResCollidingExtra },
      });

      leftSpace.compose('left-foreign-collision', {
        entry: { x: required },
        exit: { ok: required },
        tail: bridge,
        // @ts-expect-error target response `foreign: boolean` does not exist in caller response space
        targets: { go: rightResForeignKey },
      });
    };
    void _crossSpaceSoundness;

    // Runtime opaque-outer-key guard in compile also rejects non-consumed optional `provides` colliding with an opaque outer key.
    const opaqueSpace = defineSpace<{ x: number; shadow: string }, { ok: boolean }>();
    const opaqueOptProvidesTarget = opaqueSpace.compose('opaque-opt-provides-target', {
      entry: { x: required },
      exit: { ok: required },
      stages: [opaqueSpace.defineStage({
        name: 'opt-provides-shadow',
        through: { request: { provides: { shadow: optional } } },
        execute: async (facts, scope) => await scope.next(facts),
      })],
      tail: opaqueSpace.defineStage({
        name: 'opt-provides-end',
        needs: { x: required },
        returns: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });
    const opaqueOuterCaller = opaqueSpace.defineStage({
      name: 'opaque-outer-caller',
      needs: { x: required },
      into: { go: { response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.go(facts),
    });
    expect(() => compile(opaqueSpace.compose('opaque-outer', {
      entry: { x: required, shadow: required },
      exit: { ok: required },
      tail: opaqueOuterCaller,
      targets: { go: opaqueOptProvidesTarget },
    }))).toThrow(/declares optional request provides "shadow" without consuming it, which collides with an opaque outer key/);
  });
});
