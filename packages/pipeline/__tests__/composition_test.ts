import { describe, expect, it } from 'vitest';

import {
  asEntry,
  createHostScope,
  defineFacts,
  dynamic,
  ok,
  optional,
  required,
} from '../src/index.ts';
import type {
  Entry,
  FactsFromSpec,
  ManagedStream,
  Pipeline,
  Stage,
} from '../src/index.ts';

describe('Floway pipeline static typing, composition, and module-time validation', () => {
  it('enforces marker derivation, exact key checks in defineStage/compose, variance, non-widening Entry, and parent-space stage reuse', async () => {
    interface BaseRq {
      base: string;
      opt?: number;
      flag: number;
    }
    interface BaseRs {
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
    type Derived = FactsFromSpec<{ a: string; b: number; c: string | undefined }, {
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

    // Variance checks for Pipeline<in I, out O, in S> and sound Entry<I, O, S>.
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

    const checkedEntry = {} as Entry<{ a: string }, { out: string; extra: number }, BaseServices>;
    const covOutEntry: Entry<{ a: string }, { out: string }, ExtServices> = checkedEntry;
    void covOutEntry;

    // @ts-expect-error Entry is invariant in I and blocks widening to sneak undeclared keys
    const _badWidenEntry: Entry<{ a: string; undeclared: number }, { out: string }, BaseServices> = checkedEntry;
    // @ts-expect-error Entry is invariant in I and blocks narrowing to omit required keys
    const _badNarrowEntry: Entry<Record<never, never>, { out: string }, BaseServices> = checkedEntry;
    void _badWidenEntry;
    void _badNarrowEntry;

    // Parent-space stage reuse into extended space.
    const baseSpace = defineFacts<BaseRq, BaseRs, BaseServices>();
    const extSpace = baseSpace.extend<{ added: boolean }, { extOut: boolean }, ExtServices>();

    // ExactKeySpec rejects typo keys across defineStage and compose.
    const _typoChecks = (): void => {
      baseSpace.defineStage({
        name: 'typo-through',
        // @ts-expect-error `typoNeed` is not in BaseRq
        through: { request: { needs: { typoNeed: required } } },
        execute: async () => ({} as never),
      });
      baseSpace.defineStage({
        name: 'typo-terminal',
        request: { needs: { base: required } },
        // @ts-expect-error `typoOut` is not in BaseRs
        return: { typoOut: required },
        execute: async () => ({} as never),
      });
      const validTerm = baseSpace.defineStage({
        name: 'valid-term',
        request: { needs: { base: required } },
        return: { out: required },
        execute: async facts => ({ out: facts.base }),
      });
      baseSpace.compose({
        // @ts-expect-error `typoEntry` is not in BaseRq
        entry: { base: required, typoEntry: optional },
        exit: { out: required },
        ending: validTerm,
      });
      baseSpace.compose({
        entry: { base: required },
        // @ts-expect-error `typoExit` is not in BaseRs
        exit: { out: required, typoExit: optional },
        ending: validTerm,
      });
    };
    void _typoChecks;

    const baseStage = baseSpace.defineStage({
      name: 'base-tagger',
      through: {
        request: { needs: { base: required, flag: optional }, provides: { base: required } },
        response: { needs: { out: required }, provides: { out: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next({ ...facts, base: `${facts.base}:${scope.services.baseSvc}` });
        return { ...res, out: `${res.out}!` };
      },
    });

    // @ts-expect-error extended-space stage cannot compose into parent space
    const _badReverseStage: Stage<BaseRq, BaseRs, BaseServices, 'through'> = extSpace.defineStage({
      name: 'ext-only',
      through: { request: { needs: { added: required } } },
      execute: async (facts, scope) => await scope.next(facts),
    });
    void _badReverseStage;

    const extTerminal = extSpace.defineStage({
      name: 'ext-end',
      request: { needs: { base: required, added: required } },
      return: { out: required, extOut: required },
      execute: async (facts, scope) => ({
        out: `${facts.base}:${scope.services.extSvc}`,
        extOut: facts.added,
      }),
    });

    const extEntry = asEntry(extSpace.compose({
      entry: { base: required, added: required },
      exit: { out: required, extOut: required },
      stages: [baseStage],
      ending: extTerminal,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });
    const call = host.run(extEntry, { base: 'hi', added: true }, { services: { baseSvc: 'B', extSvc: 7 } });
    const answer = await call;
    host.abort(call).discard();
    host.close();

    expect(answer).toEqual({ out: 'hi:B:7!', extOut: true });
  });

  it('validates consumption order, required needs, in-place return arms, and unified optional exit keys at compose time', () => {
    const space = defineFacts<
      { raw: string; parsed: number; headers: string; optHint: string },
      { http: number; outcome: string; usageModelKey: string; temp: number }
    >();

    const consumeRaw = space.defineStage({
      name: 'consume-raw',
      through: {
        request: { needs: { raw: required }, provides: { parsed: required }, consumes: ['raw'] },
      },
      execute: async (facts, scope) => {
        const { raw, ...rest } = facts;
        return await scope.next({ ...rest, parsed: raw.length });
      },
    });

    const readRawAgain = space.defineStage({
      name: 'read-raw-again',
      request: { needs: { raw: optional } },
      return: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });

    const reprovideRaw = space.defineStage({
      name: 'reprovide-raw',
      through: {
        request: { needs: { parsed: required }, provides: { raw: required } },
      },
      execute: async (facts, scope) => await scope.next({ ...facts, raw: String(facts.parsed) }),
    });

    // Consumed key needed again without re-providing -> throws synchronously at compose.
    expect(() => space.compose({
      entry: { raw: required },
      exit: { http: required, outcome: required },
      stages: [consumeRaw],
      ending: readRawAgain,
    })).toThrow(/consumed and not re-provided/);

    // Re-provided before later need -> succeeds.
    expect(() => space.compose({
      entry: { raw: required },
      exit: { http: required, outcome: required },
      stages: [consumeRaw, reprovideRaw],
      ending: readRawAgain,
    })).not.toThrow();

    // Missing required key in entry -> throws synchronously.
    const needsParsed = space.defineStage({
      name: 'needs-parsed',
      request: { needs: { parsed: required } },
      return: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => space.compose({
      entry: { raw: required },
      exit: { http: required, outcome: required },
      ending: needsParsed,
    })).toThrow(/requires request key "parsed"/);

    // Unified provider pattern: entry declares unused required headers, exit declares optional usageModelKey omitted by ending & return arm.
    const authRetry = space.defineStage({
      name: 'auth-retry',
      through: {
        request: { needs: { parsed: required, optHint: optional } },
      },
      return: { http: required, outcome: required },
      execute: async (facts, scope) => await scope.next(facts),
    });
    expect(() => space.compose({
      entry: { headers: required, parsed: required },
      exit: { http: required, outcome: required, usageModelKey: optional },
      stages: [authRetry],
      ending: needsParsed,
    })).not.toThrow();

    // In-place return failing to cover a surrounding stage's required response key -> throws synchronously.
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
      return: { http: required, outcome: required },
      execute: async (facts, scope) => await scope.next(facts),
    });
    const endingWithTemp = space.defineStage({
      name: 'ending-with-temp',
      return: { http: required, outcome: required, temp: required },
      execute: async () => ({ http: 200, outcome: 'ok', temp: 1 }),
    });
    expect(() => space.compose({
      entry: {},
      exit: { http: required, outcome: required },
      stages: [outerNeedsTemp, innerMissingTemp],
      ending: endingWithTemp,
    })).toThrow(/requires response key "temp"/);

    // Undeclared response key escaping to exit -> throws synchronously.
    expect(() => space.compose({
      entry: {},
      exit: { http: required, outcome: required },
      ending: endingWithTemp,
    })).toThrow(/undeclared exit key "temp"/);
  });

  it('supports mutually recursive thunk into targets and homogeneous dynamic(edge) maps including {}', async () => {
    const space = defineFacts<{ hops: number; provider: string }, { result: string }>();

    const finish = space.defineStage({
      name: 'finish',
      request: { needs: { hops: required } },
      return: { result: required },
      execute: async facts => ({ result: `done:${facts.hops}` }),
    });

    const bounceA = space.defineStage({
      name: 'bounce-a',
      request: { needs: { hops: required } },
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
      request: { needs: { hops: required } },
      into: {
        toA: { request: { provides: { hops: required } }, response: { needs: { result: required } } },
      },
      execute: async (facts, scope) => await scope.into.toA({ ...facts, hops: facts.hops - 1 }),
    });

    const finishPipe = space.compose({
      entry: { hops: required },
      exit: { result: required },
      ending: finish,
    });

    const pipeA: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose({
      entry: { hops: required },
      exit: { result: required },
      ending: bounceA,
      targets: { toB: () => pipeB, done: finishPipe },
    });

    const pipeB: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose({
      entry: { hops: required },
      exit: { result: required },
      ending: bounceB,
      targets: { toA: () => pipeA },
    });

    const mutualEntry = asEntry(pipeA);
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });
    const call = host.run(mutualEntry, { hops: 4 }, { services: {} });
    expect(await call).toEqual({ result: 'done:0' });
    host.abort(call).discard();

    // Dynamic homogeneous map (both populated and empty `{}`).
    const router = space.defineStage({
      name: 'dynamic-router',
      request: { needs: { provider: required, hops: required } },
      return: { result: required },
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

    const emptyEntry = asEntry(space.compose({
      entry: { provider: required, hops: required },
      exit: { result: required },
      ending: router,
      targets: {},
    }));
    const populatedEntry = asEntry(space.compose({
      entry: { provider: required, hops: required },
      exit: { result: required },
      ending: router,
      targets: { alpha: finishPipe },
    }));

    const callEmpty = host.run(emptyEntry, { provider: 'alpha', hops: 2 }, { services: {} });
    expect(await callEmpty).toEqual({ result: 'missing:alpha' });
    host.abort(callEmpty).discard();

    const callPopulated = host.run(populatedEntry, { provider: 'alpha', hops: 2 }, { services: {} });
    expect(await callPopulated).toEqual({ result: 'done:2' });
    host.abort(callPopulated).discard();
    host.close();
  });

  it('propagates opaqueOuterKeys across into boundaries, rejecting both target optional entry collisions and internal stage optional needs', () => {
    const space = defineFacts<{ x: number; shadow: string }, { ok: boolean }>();

    const leafWithOptionalShadow = space.compose({
      entry: { x: required, shadow: optional },
      exit: { ok: required },
      ending: space.defineStage({
        name: 'leaf',
        request: { needs: { x: required, shadow: optional } },
        return: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });

    const forward = space.defineStage({
      name: 'forward',
      request: { needs: { x: required } },
      into: { next: { response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.next(facts),
    });

    // Target optional entry collision.
    const middleUnchanged = space.compose({
      entry: { x: required },
      exit: { ok: required },
      ending: forward,
      targets: { next: leafWithOptionalShadow },
    });
    expect(() => asEntry(space.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: forward,
      targets: { next: middleUnchanged },
    }))).toThrow(/collides with an opaque outer key/);

    // Internal stage optional need inside a linked target assembly (entry omits `shadow`, stage reads `shadow: optional`) -> rejected.
    const sneakyInternalReader = space.compose({
      entry: { x: required },
      exit: { ok: required },
      ending: space.defineStage({
        name: 'sneaky-reader',
        request: { needs: { x: required, shadow: optional } },
        return: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });
    expect(() => asEntry(space.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: forward,
      targets: { next: sneakyInternalReader },
    }))).toThrow(/declares optional request need "shadow", which collides with an opaque outer key/);

    // Optional provides retains `shadow` in opaqueOuterKeys -> still rejected.
    const optionalProvidesShadow = space.defineStage({
      name: 'opt-provides-shadow',
      through: { request: { provides: { shadow: optional } } },
      execute: async (facts, scope) => await scope.next(facts),
    });
    expect(() => asEntry(space.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: forward,
      targets: {
        next: space.compose({
          entry: { x: required },
          exit: { ok: required },
          stages: [optionalProvidesShadow],
          ending: forward,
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
    expect(() => asEntry(space.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: forward,
      targets: {
        next: space.compose({
          entry: { x: required },
          exit: { ok: required },
          stages: [requiredProvidesShadow],
          ending: forward,
          targets: { next: leafWithOptionalShadow },
        }),
      },
    }))).not.toThrow();

    // Consumes clears `shadow` from opaqueOuterKeys -> accepted.
    const consumeShadowEdge = space.defineStage({
      name: 'consume-shadow-edge',
      request: { needs: { x: required } },
      into: { next: { request: { consumes: ['shadow'] }, response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.next(facts),
    });
    expect(() => asEntry(space.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: forward,
      targets: {
        next: space.compose({
          entry: { x: required },
          exit: { ok: required },
          ending: consumeShadowEdge,
          targets: { next: leafWithOptionalShadow },
        }),
      },
    }))).not.toThrow();
  });

  it('forwards caller-space HandleExtractors across cross-space into without type-collision corruption in both passing and leak paths', async () => {
    interface CallerCarrier {
      readonly callerStream: ManagedStream<string, never>;
    }
    interface TargetCarrier {
      readonly targetStream: ManagedStream<number, never>;
    }

    let callerExtractorCalls = 0;
    let targetReqExtractorCalls = 0;
    let targetResExtractorCalls = 0;

    const baseCaller = defineFacts<
      { passCarrier: CallerCarrier; payload: { aStream: ManagedStream<string, never> } },
      { outcome: string }
    >({
      request: {
        passCarrier: v => {
          callerExtractorCalls += 1;
          return v.callerStream;
        },
        payload: v => v.aStream,
      },
    });

    // Inherit extractors via .extend() shallow merge.
    const callerSpace = baseCaller.extend<{ extra: number }>({});

    // Target space reuses BOTH key names `passCarrier` and `payload` with completely different shapes.
    const targetSpace = defineFacts<
      { passCarrier: TargetCarrier; payload: { plainText: string } },
      { outcome: { text: string }; targetResCarrier: TargetCarrier }
    >({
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
    });

    // (a) Passing path: target produces `targetResCarrier.targetStream` which crosses back through `into` to caller and is discarded by caller's `abort(subCall).discard()`.
    let drainedPassingTargetStream = false;
    let drainedPayloadStream = false;
    let reachedPostSubCallDiscard = false;

    const targetPassingPipe = targetSpace.compose({
      entry: { payload: required },
      exit: { outcome: required, targetResCarrier: required },
      ending: targetSpace.defineStage({
        name: 'target-passing',
        request: { needs: { payload: required } },
        return: { outcome: required, targetResCarrier: required },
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
      request: { needs: { payload: required, extra: required } },
      into: {
        toTarget: {
          target: targetSpace,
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
    const passingEntry = asEntry(callerWithTargetRes.compose({
      entry: { payload: required, extra: required },
      exit: { outcome: required, targetResCarrier: required },
      ending: passingBridge,
      targets: { toTarget: targetPassingPipe },
    }));

    const runnerSpace = defineFacts<Record<never, never>, { text: string }>();
    const runnerEntry = asEntry(runnerSpace.compose({
      entry: {},
      exit: { text: required },
      ending: runnerSpace.defineStage({
        name: 'runner-passing',
        return: { text: required },
        execute: async (_facts, scope) => {
          const payloadStream = scope.createStream(async function* () {
            try { yield ok('payload'); } finally { drainedPayloadStream = true; }
          });
          const subCall = scope.run(passingEntry, { payload: { aStream: payloadStream }, extra: 5 }, { services: {} });
          const subRes = await subCall;
          // Must discover `targetResCarrier.targetStream` via preserved target response extractor and discard cleanly!
          scope.abort(subCall).discard();
          reachedPostSubCallDiscard = true;
          return { text: subRes.outcome };
        },
      }),
    }));

    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); }, log: () => {} });
    const c1 = host1.run(runnerEntry, {}, { services: {} });
    expect(await c1).toEqual({ text: 'CONVERTED-5' });
    host1.abort(c1).discard();
    host1.close();
    await Promise.allSettled(bg1);

    expect(reachedPostSubCallDiscard).toBe(true);
    expect(drainedPayloadStream).toBe(true);
    expect(drainedPassingTargetStream).toBe(true);
    expect(targetResExtractorCalls).toBeGreaterThan(0);

    // (b) Unconsumed caller-space request composite handle forwarded across cross-space `into` without colliding with target's `passCarrier` extractor.
    let drainedPassStream = false;
    const leakEntry = asEntry(callerWithTargetRes.compose({
      entry: { passCarrier: required, payload: required, extra: required },
      exit: { outcome: required, targetResCarrier: required },
      ending: passingBridge,
      targets: { toTarget: targetPassingPipe },
    }));

    const leakRunnerEntry = asEntry(runnerSpace.compose({
      entry: {},
      exit: { text: required },
      ending: runnerSpace.defineStage({
        name: 'runner-leak',
        return: { text: required },
        execute: async (_facts, scope) => {
          const passStream = scope.createStream(async function* () {
            try { yield ok('pass'); } finally { drainedPassStream = true; }
          });
          const payloadStream = scope.createStream(async function* () { yield ok('p'); });
          const sub = scope.run(
            leakEntry,
            { passCarrier: { callerStream: passStream }, payload: { aStream: payloadStream }, extra: 1 },
            { services: {} },
          );
          try {
            await sub;
          } finally {
            scope.abort(sub).discard();
          }
          return { text: 'unreachable' };
        },
      }),
    }));

    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); }, log: () => {} });
    const c2 = host2.run(leakRunnerEntry, {}, { services: {} });
    await expect(c2).rejects.toThrow(/unfulfilled stream custody/);
    host2.abort(c2).discard();
    host2.close();
    await Promise.allSettled(bg2);

    expect(callerExtractorCalls).toBeGreaterThan(0);
    expect(targetReqExtractorCalls).toBe(0);
    expect(drainedPassStream).toBe(true);

    // Static cross-space into validation: target-side keys must belong to targetSpace, caller-side keys to callerSpace.
    const _badTargetKey = (): void => {
      callerSpace.defineStage({
        name: 'bad-cross-space',
        request: { needs: { payload: required } },
        // @ts-expect-error `extra` belongs to callerSpace, not targetSpace
        into: {
          toTarget: {
            target: targetSpace,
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
      const leftSpace = defineFacts<{ x: string; shadow: number }, { ok: boolean; extra: string }>();
      const rightSpace = defineFacts<{ x: string; shadow: string }, { ok: boolean; extra: number; foreign: boolean }>();

      const bridge = leftSpace.defineStage({
        name: 'soundness-bridge',
        request: { needs: { x: required } },
        into: {
          go: {
            target: rightSpace,
            response: { needs: { ok: required } },
          },
        },
        execute: async (facts, scope) => await scope.into.go(facts),
      });

      const rightReqRequiredShadow = rightSpace.compose({
        entry: { x: required, shadow: required },
        exit: { ok: required },
        ending: rightSpace.defineStage({
          name: 'right-req-shadow',
          request: { needs: { x: required, shadow: required } },
          return: { ok: required },
          execute: async () => ({ ok: true }),
        }),
      });

      const rightReqOptionalShadow = rightSpace.compose({
        entry: { x: required, shadow: optional },
        exit: { ok: required },
        ending: rightSpace.defineStage({
          name: 'right-opt-shadow',
          request: { needs: { x: required, shadow: optional } },
          return: { ok: required },
          execute: async () => ({ ok: true }),
        }),
      });

      const rightResCollidingExtra = rightSpace.compose({
        entry: { x: required },
        exit: { ok: required, extra: required },
        ending: rightSpace.defineStage({
          name: 'right-res-extra',
          request: { needs: { x: required } },
          return: { ok: required, extra: required },
          execute: async () => ({ ok: true, extra: 42 }),
        }),
      });

      const rightResForeignKey = rightSpace.compose({
        entry: { x: required },
        exit: { ok: required, foreign: required },
        ending: rightSpace.defineStage({
          name: 'right-res-foreign',
          request: { needs: { x: required } },
          return: { ok: required, foreign: required },
          execute: async () => ({ ok: true, foreign: true }),
        }),
      });

      leftSpace.compose({
        entry: { x: required, shadow: required },
        exit: { ok: required },
        ending: bridge,
        // @ts-expect-error caller `shadow: number` is incompatible with target required `shadow: string`
        targets: { go: rightReqRequiredShadow },
      });

      leftSpace.compose({
        entry: { x: required, shadow: required },
        exit: { ok: required },
        ending: bridge,
        // @ts-expect-error caller `shadow: number` is incompatible with target optional `shadow?: string`
        targets: { go: rightReqOptionalShadow },
      });

      leftSpace.compose({
        entry: { x: required },
        exit: { ok: required, extra: required },
        ending: bridge,
        // @ts-expect-error target response `extra: number` is incompatible with caller `extra: string`
        targets: { go: rightResCollidingExtra },
      });

      leftSpace.compose({
        entry: { x: required },
        exit: { ok: required },
        ending: bridge,
        // @ts-expect-error target response `foreign: boolean` does not exist in caller response space
        targets: { go: rightResForeignKey },
      });
    };
    void _crossSpaceSoundness;

    // Runtime opaque-outer-key guard in asEntry also rejects non-consumed optional `provides` colliding with an opaque outer key.
    const opaqueSpace = defineFacts<{ x: number; shadow: string }, { ok: boolean }>();
    const opaqueOptProvidesTarget = opaqueSpace.compose({
      entry: { x: required },
      exit: { ok: required },
      stages: [opaqueSpace.defineStage({
        name: 'opt-provides-shadow',
        through: { request: { provides: { shadow: optional } } },
        execute: async (facts, scope) => await scope.next(facts),
      })],
      ending: opaqueSpace.defineStage({
        name: 'opt-provides-end',
        request: { needs: { x: required } },
        return: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    });
    const opaqueOuterCaller = opaqueSpace.defineStage({
      name: 'opaque-outer-caller',
      request: { needs: { x: required } },
      into: { go: { response: { needs: { ok: required } } } },
      execute: async (facts, scope) => await scope.into.go(facts),
    });
    expect(() => asEntry(opaqueSpace.compose({
      entry: { x: required, shadow: required },
      exit: { ok: required },
      ending: opaqueOuterCaller,
      targets: { go: opaqueOptProvidesTarget },
    }))).toThrow(/declares optional request provides "shadow" without consuming it, which collides with an opaque outer key/);
  });
});
