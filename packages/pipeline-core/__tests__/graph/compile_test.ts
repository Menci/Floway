import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  createHostScope,
  defineSpace,
  dynamic,
  optional,
  required,
} from '../../src/index.ts';
import type {
  Branch,
  CompiledPipeline,
  PickSpec,
  Pipeline,
  Resource,
  Step,
  Tail,
} from '../../src/index.ts';

describe('Floway pipeline static typing, composition, and whole-graph compilation', () => {
  it('enforces marker derivation, exact key checks, phantom passthrough brands, variance, non-widening CompiledPipeline, and parent-space stage reuse', async () => {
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

    // Variance checks for Pipeline<in Req, out Res, in S> and sound CompiledPipeline<Req, Res, S>.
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

    // @ts-expect-error CompiledPipeline is invariant in Req and blocks widening to sneak undeclared keys
    const _badWidenCompiled: CompiledPipeline<{ a: string; undeclared: number }, { out: string }, BaseServices> = checkedCompiled;
    // @ts-expect-error CompiledPipeline is invariant in Req and blocks narrowing to omit required keys
    const _badNarrowCompiled: CompiledPipeline<Record<never, never>, { out: string }, BaseServices> = checkedCompiled;
    void _badWidenCompiled;
    void _badNarrowCompiled;

    // Parent-space stage reuse into extended space.
    interface ExtReq extends BaseReq {
      added: boolean;
    }
    interface ExtRes extends BaseRes {
      extOut: boolean;
    }
    const baseSpace = defineSpace<BaseReq, BaseRes, BaseServices>();
    const extSpace = defineSpace<ExtReq, ExtRes, ExtServices>();

    // ExactKeySpec rejects typo keys across stage builders and compose; Step vs Tail vs unbound Branch are disjoint;
    // phantom passthrough brands catch dropped open-set carriers at compile time.
    const _staticChecks = (): void => {
      baseSpace.stage.step({
        name: 'typo-step',
        // @ts-expect-error `typoProv` is not in BaseReq
        request: { provides: { typoProv: required } },
        execute: async (req, scope) => await scope.next(req as never),
      });
      baseSpace.stage.terminal({
        name: 'typo-need',
        // @ts-expect-error `typoNeed` is not in BaseReq
        request: { typoNeed: required },
        response: { out: required },
        execute: async () => ({ out: 'x' }),
      });
      baseSpace.stage.terminal({
        name: 'typo-tail',
        request: { base: required },
        // @ts-expect-error `typoOut` is not in BaseRes
        response: { typoOut: required },
        execute: async () => ({} as never),
      });
      const validTail: Tail<BaseReq, BaseRes, BaseServices> = baseSpace.stage.terminal({
        name: 'valid-tail',
        request: { base: required },
        response: { out: required },
        execute: async req => ({ out: req.base }),
      });

      const unboundBranch: Branch<BaseReq, BaseRes, BaseServices> = baseSpace.stage.branch({
        name: 'unbound',
        request: { base: required },
        to: { go: { response: { needs: { out: required } } } },
        execute: async (req, scope) => await scope.to.go(req),
      });

      baseSpace.compose('typo-request', {
        // @ts-expect-error `typoReq` is not in BaseReq
        request: { base: required, typoReq: optional },
        response: { out: required },
        stages: [validTail],
      });
      baseSpace.compose('typo-response', {
        request: { base: required },
        // @ts-expect-error `typoRes` is not in BaseRes
        response: { out: required, typoRes: optional },
        stages: [validTail],
      });
      baseSpace.compose('unbound-branch', {
        request: { base: required },
        response: { out: required },
        // @ts-expect-error unbound branch must be bound with .to(targets) before compose
        stages: [unboundBranch],
      });
      baseSpace.compose('empty-stages', {
        request: { base: required },
        response: { out: required },
        // @ts-expect-error stages must end with a Tail
        stages: [],
      });

      // Phantom passthrough brands catch dropped open-set carriers on step and branch.
      baseSpace.stage.step({
        name: 'forgot-req-spread',
        request: { needs: { base: required }, provides: { flag: required } },
        execute: async (req, scope) => {
          // @ts-expect-error missing [REQUEST_PASSTHROUGH] brand — forgot `...req`
          return await scope.next({ base: req.base, flag: 1 });
        },
      });
      baseSpace.stage.step({
        name: 'forgot-strip-consumed',
        request: { needs: { base: required }, consumes: ['base'], provides: { flag: required } },
        execute: async (req, scope) => {
          // @ts-expect-error consumed key `base` must be stripped via destructuring
          return await scope.next({ ...req, flag: 1 });
        },
      });
      baseSpace.stage.step({
        name: 'forgot-res-spread',
        request: { needs: { base: required } },
        response: { needs: { out: required }, provides: { out: required } },
        // @ts-expect-error missing [RESPONSE_PASSTHROUGH] brand — forgot `...res`
        execute: async (req, scope) => {
          const res = await scope.next(req);
          return { out: res.out };
        },
      });
      baseSpace.stage.step({
        name: 'swapped-req-as-res',
        request: { needs: { base: required } },
        // @ts-expect-error [REQUEST_PASSTHROUGH] is not assignable to [RESPONSE_PASSTHROUGH]
        execute: async req => req,
      });
      baseSpace.stage.branch({
        name: 'branch-forgot-req-spread',
        request: { base: required },
        to: { go: { response: { needs: { out: required } } } },
        execute: async (req, scope) => {
          // @ts-expect-error missing [REQUEST_PASSTHROUGH] brand on branch target call
          return await scope.to.go({ base: req.base });
        },
      });
    };
    void _staticChecks;

    const baseStage: Step<BaseReq, BaseRes, BaseServices> = baseSpace.stage.step({
      name: 'base-tagger',
      request: {
        needs: { base: required, flag: optional },
        provides: { base: required },
      },
      response: { needs: { out: required }, provides: { out: required } },
      execute: async (req, scope) => {
        const res = await scope.next({ ...req, base: `${req.base}:${scope.services.baseSvc}` });
        return { ...res, out: `${res.out}!` };
      },
    });

    // @ts-expect-error extended-space step cannot compose into parent space
    const _badReverseStage: Step<BaseReq, BaseRes, BaseServices> = extSpace.stage.step({
      name: 'ext-only',
      request: { needs: { added: required } },
      execute: async (req, scope) => await scope.next(req),
    });
    void _badReverseStage;

    const extTail = extSpace.stage.terminal({
      name: 'ext-end',
      request: { base: required, added: required },
      response: { out: required, extOut: required },
      execute: async (req, scope) => ({
        out: `${req.base}:${scope.services.extSvc}`,
        extOut: req.added,
      }),
    });

    const extCompiled = compile(extSpace.compose('ext-demo', {
      request: { base: required, added: required },
      response: { out: required, extOut: required },
      stages: [baseStage, extTail],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(extCompiled, { base: 'hi', added: true }, { baseSvc: 'B', extSvc: 7 });
    const res = await call;
    host.cancel(call);
    host.close();

    expect(res).toEqual({ out: 'hi:B:7!', extOut: true });
  });

  it('validates pipeline shape at compose time and checks consumption order, unavailable consumes, required needs, shortCircuit arms, and response keys at compile time', () => {
    const space = defineSpace<
      { raw: string; parsed: number; headers: string; optHint: string },
      { http: number; outcome: string; usageModelKey: string; temp: number }
    >();

    const consumeRaw = space.stage.step({
      name: 'consume-raw',
      request: { needs: { raw: required }, provides: { parsed: required }, consumes: ['raw'] },
      execute: async (req, scope) => {
        const { raw, ...rest } = req;
        return await scope.next({ ...rest, parsed: raw.length });
      },
    });

    const readRawAgain = space.stage.terminal({
      name: 'read-raw-again',
      request: { raw: optional },
      response: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });

    const reprovideRaw = space.stage.step({
      name: 'reprovide-raw',
      request: { needs: { parsed: required }, provides: { raw: required } },
      execute: async (req, scope) => await scope.next({ ...req, raw: String(req.parsed) }),
    });

    // Empty pipeline name and unbound branch rejected structurally at compose.
    expect(() => space.compose('   ', {
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/non-empty pipeline name/);

    const unbound = space.stage.branch({
      name: 'unbound-at-runtime',
      to: { go: { response: { needs: { http: required, outcome: required } } } },
      execute: async (req, scope) => await scope.to.go(req),
    });
    expect(() => space.compose('missing-to', {
      request: {},
      response: { http: required, outcome: required },
      stages: [unbound as unknown as Tail<any, any, any>],
    })).toThrow(/must be bound with \.to\(targets\)/);

    // Consumed key needed again without re-providing -> throws synchronously at compile, citing pipeline name.
    expect(() => compile(space.compose('bad-consume-order', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [consumeRaw, readRawAgain],
    }))).toThrow(/Pipeline "bad-consume-order".*consumed and not re-provided/);

    // Consuming a key never provided upstream (and not optional in needs) -> throws synchronously at compile.
    const consumeUnavailableReq = space.stage.step({
      name: 'consume-unavailable-req',
      request: { consumes: ['optHint'] },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unavailable-req-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeUnavailableReq, readRawAgain],
    }))).toThrow(/consumes key "optHint", which is unavailable/);

    const consumeUnavailableRes = space.stage.step({
      name: 'consume-unavailable-res',
      response: { consumes: ['temp'] },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unavailable-res-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeUnavailableRes, readRawAgain],
    }))).toThrow(/consumes key "temp", which is unavailable/);

    // Consuming an optional-needed response key across a shortCircuit arm that omits it -> accepted,
    // while double-consuming it still fails.
    const consumeOptionalUsage = space.stage.step({
      name: 'consume-optional-usage',
      response: {
        needs: { http: required, outcome: required, usageModelKey: optional },
        consumes: ['usageModelKey'],
      },
      execute: async (req, scope) => {
        const { usageModelKey: _u, ...rest } = await scope.next(req);
        return rest;
      },
    });
    const innerShortCircuit = space.stage.step({
      name: 'inner-short-circuit',
      shortCircuit: { http: required, outcome: required },
      execute: async (req, scope) => await scope.next(req),
    });
    const tailWithOptionalUsage = space.stage.terminal({
      name: 'tail-with-usage',
      response: { http: required, outcome: required, usageModelKey: optional },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => compile(space.compose('optional-res-consume-ok', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalUsage, innerShortCircuit, tailWithOptionalUsage],
    }))).not.toThrow();
    expect(() => compile(space.compose('optional-res-double-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalUsage, consumeOptionalUsage, tailWithOptionalUsage],
    }))).toThrow(/consumed and not re-provided/);

    // Re-provided before later need -> succeeds.
    expect(() => compile(space.compose('reprovided', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [consumeRaw, reprovideRaw, readRawAgain],
    }))).not.toThrow();

    // Missing required key in request -> throws synchronously at compile.
    const needsParsed = space.stage.terminal({
      name: 'needs-parsed',
      request: { parsed: required },
      response: { http: required, outcome: required },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => compile(space.compose('missing-parsed', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [needsParsed],
    }))).toThrow(/Pipeline "missing-parsed".*requires request key "parsed"/);

    // Unified upstream pattern: request declares unused required headers, response declares optional usageModelKey omitted by terminal & shortCircuit.
    const authRetry = space.stage.step({
      name: 'auth-retry',
      request: { needs: { parsed: required, optHint: optional } },
      shortCircuit: { http: required, outcome: required },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unified-upstream', {
      request: { headers: required, parsed: required },
      response: { http: required, outcome: required, usageModelKey: optional },
      stages: [authRetry, needsParsed],
    }))).not.toThrow();

    // ShortCircuit failing to cover a surrounding stage's required response key -> throws synchronously at compile.
    const outerNeedsTemp = space.stage.step({
      name: 'outer-needs-temp',
      response: { needs: { temp: required }, consumes: ['temp'] },
      execute: async (req, scope) => {
        const { temp: _t, ...rest } = await scope.next(req);
        return rest;
      },
    });
    const innerMissingTemp = space.stage.step({
      name: 'inner-missing-temp',
      shortCircuit: { http: required, outcome: required },
      execute: async (req, scope) => await scope.next(req),
    });
    const tailWithTemp = space.stage.terminal({
      name: 'tail-with-temp',
      response: { http: required, outcome: required, temp: required },
      execute: async () => ({ http: 200, outcome: 'ok', temp: 1 }),
    });
    expect(() => compile(space.compose('missing-temp-arm', {
      request: {},
      response: { http: required, outcome: required },
      stages: [outerNeedsTemp, innerMissingTemp, tailWithTemp],
    }))).toThrow(/Pipeline "missing-temp-arm".*requires response key "temp"/);

    // Undeclared response key escaping to pipeline response -> throws synchronously at compile.
    expect(() => compile(space.compose('escaping-temp', {
      request: {},
      response: { http: required, outcome: required },
      stages: [tailWithTemp],
    }))).toThrow(/Pipeline "escaping-temp".*undeclared response key "temp"/);
  });

  it('supports mutually recursive thunk branch targets and immutable reuse of dynamic(edge) branches including {}', async () => {
    const space = defineSpace<{ hops: number; provider: string }, { result: string }>();

    const finish = space.stage.terminal({
      name: 'finish',
      request: { hops: required },
      response: { result: required },
      execute: async req => ({ result: `done:${req.hops}` }),
    });

    const bounceA = space.stage.branch({
      name: 'bounce-a',
      request: { hops: required },
      to: {
        toB: { request: { provides: { hops: required } }, response: { needs: { result: required } } },
        done: { response: { needs: { result: required } } },
      },
      execute: async (req, scope) => {
        if (req.hops <= 0) return await scope.to.done(req);
        return await scope.to.toB({ ...req, hops: req.hops - 1 });
      },
    });

    const bounceB = space.stage.branch({
      name: 'bounce-b',
      request: { hops: required },
      to: {
        toA: { request: { provides: { hops: required } }, response: { needs: { result: required } } },
      },
      execute: async (req, scope) => await scope.to.toA({ ...req, hops: req.hops - 1 }),
    });

    const finishPipe = space.compose('finish', {
      request: { hops: required },
      response: { result: required },
      stages: [finish],
    });

    const pipeA: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose('pipe-a', {
      request: { hops: required },
      response: { result: required },
      stages: [bounceA.to({ toB: () => pipeB, done: finishPipe })],
    });

    const pipeB: Pipeline<{ hops: number }, { result: string }, unknown> = space.compose('pipe-b', {
      request: { hops: required },
      response: { result: required },
      stages: [bounceB.to({ toA: () => pipeA })],
    });

    const mutualCompiled = compile(pipeA);
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(mutualCompiled, { hops: 4 }, {});
    expect(await call).toEqual({ result: 'done:0' });
    host.cancel(call);

    // Dynamic homogeneous map reused across both empty `{}` and populated bindings without mutating `router`.
    const router = space.stage.branch({
      name: 'dynamic-router',
      request: { provider: required, hops: required },
      shortCircuit: { result: required },
      to: dynamic({
        request: { consumes: ['provider'] },
        response: { needs: { result: required } },
      }),
      execute: async (req, scope) => {
        const target = scope.to[req.provider];
        if (target === undefined) return { result: `missing:${req.provider}` };
        const { provider: _p, ...rest } = req;
        return await target(rest);
      },
    });

    const emptyCompiled = compile(space.compose('dynamic-empty', {
      request: { provider: required, hops: required },
      response: { result: required },
      stages: [router.to({})],
    }));
    const populatedCompiled = compile(space.compose('dynamic-populated', {
      request: { provider: required, hops: required },
      response: { result: required },
      stages: [router.to({ alpha: finishPipe })],
    }));

    const callEmpty = host.run(emptyCompiled, { provider: 'alpha', hops: 2 }, {});
    expect(await callEmpty).toEqual({ result: 'missing:alpha' });
    host.cancel(callEmpty);

    const callPopulated = host.run(populatedCompiled, { provider: 'alpha', hops: 2 }, {});
    expect(await callPopulated).toEqual({ result: 'done:2' });
    host.cancel(callPopulated);
    host.close();
  });

  it('shallow-projects requests at branch boundaries so outer keys never leak into target pipelines', async () => {
    const outerSpace = defineSpace<{ x: number; shadow: number }, { observedShadow: string; ok: boolean }>();
    const innerSpace = defineSpace<{ x: number; shadow: string }, { observedShadow: string; ok: boolean }>();

    const leafWithOptionalShadow = innerSpace.compose('leaf-opt-shadow', {
      request: { x: required, shadow: optional },
      response: { observedShadow: required, ok: required },
      stages: [innerSpace.stage.terminal({
        name: 'leaf',
        request: { x: required, shadow: optional },
        response: { observedShadow: required, ok: required },
        execute: async req => ({
          observedShadow: Object.hasOwn(req, 'shadow') ? `present:${req.shadow}` : 'absent',
          ok: req.x === 42,
        }),
      })],
    });

    const innerForward = innerSpace.stage.branch({
      name: 'inner-forward',
      request: { x: required },
      to: { next: { response: { needs: { observedShadow: required, ok: required } } } },
      execute: async (req, scope) => await scope.to.next(req),
    });

    const middleOmitsShadow = innerSpace.compose('middle-omits-shadow', {
      request: { x: required },
      response: { observedShadow: required, ok: required },
      stages: [innerForward.to({ next: leafWithOptionalShadow })],
    });

    const outerForward = outerSpace.stage.branch({
      name: 'outer-forward',
      request: { x: required },
      to: {
        next: {
          space: innerSpace,
          response: { needs: { observedShadow: required, ok: required } },
        },
      },
      execute: async (req, scope) => await scope.to.next(req),
    });

    // Outer has `shadow: number`; middle omits `shadow`; leaf declares `shadow?: string`.
    // Boundary projection drops `shadow` entering middle, so leaf cleanly observes `shadow` as absent.
    const compiled = compile(outerSpace.compose('outer-projected', {
      request: { x: required, shadow: required },
      response: { observedShadow: required, ok: required },
      stages: [outerForward.to({ next: middleOmitsShadow })],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(compiled, { x: 42, shadow: 999 }, {});
    expect(await call).toEqual({ observedShadow: 'absent', ok: true });
    host.cancel(call);
    host.close();
  });

  it('carries composite resources across cross-space branches, enforces caller custody when outer resources are projected away, and preserves bidirectional cross-space soundness', async () => {
    interface CallerCarrier {
      readonly callerResource: Resource<{ read: () => string }>;
    }
    interface TargetCarrier {
      readonly targetResource: Resource<{ read: () => number }>;
    }

    interface CallerReq {
      passCarrier: CallerCarrier;
      payload: { aResource: Resource<{ read: () => string }> };
      extra: number;
    }
    interface CallerRes {
      outcome: string;
    }
    interface CallerWithTargetRes extends CallerRes {
      targetResCarrier: TargetCarrier;
    }

    const callerSpace = defineSpace<CallerReq, CallerRes>();

    // Target space reuses BOTH key names `passCarrier` and `payload` with completely different shapes.
    const targetSpace = defineSpace<
      { passCarrier: TargetCarrier; payload: { plainText: string } },
      { outcome: { text: string }; targetResCarrier: TargetCarrier }
    >();

    // (a) Passing path: target produces `targetResCarrier.targetResource` which crosses back through branch to caller and is disposed by caller's `cancel(subCall)`.
    let disposedPassingTarget = false;
    let disposedPayload = false;
    let reachedPostSubCallCancel = false;

    const targetPassingPipe = targetSpace.compose('target-passing-pipe', {
      request: { payload: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [targetSpace.stage.terminal({
        name: 'target-passing',
        request: { payload: required },
        response: { outcome: required, targetResCarrier: required },
        execute: async (req, scope) => {
          const targetResource = scope.createResource({
            setup: () => ({
              open: () => ({ read: () => 99 }),
              dispose: () => { disposedPassingTarget = true; },
            }),
          });
          return {
            outcome: { text: req.payload.plainText.toUpperCase() },
            targetResCarrier: carryResources({ targetResource }, targetResource),
          };
        },
      })],
    });

    const passingBridge = callerSpace.stage.branch({
      name: 'passing-bridge',
      request: { payload: required, extra: required },
      to: {
        toTarget: {
          space: targetSpace,
          request: { consumes: ['payload', 'extra'], provides: { payload: required } },
          response: { needs: { outcome: required }, consumes: ['outcome'], provides: { outcome: required } },
        },
      },
      execute: async (req, scope) => {
        const { payload, extra, ...rest } = req;
        scope.discard(payload.aResource);
        const res = await scope.to.toTarget({ ...rest, payload: { plainText: `converted-${extra}` } });
        const { outcome, ...resRest } = res;
        return { ...resRest, outcome: outcome.text };
      },
    });

    const callerWithTargetRes = defineSpace<CallerReq, CallerWithTargetRes>();
    const passingCompiled = compile(callerWithTargetRes.compose('passing-outer', {
      request: { payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const runnerSpace = defineSpace<Record<never, never>, { text: string }>();
    const runnerCompiled = compile(runnerSpace.compose('runner-passing', {
      request: {},
      response: { text: required },
      stages: [runnerSpace.stage.terminal({
        name: 'runner-passing',
        response: { text: required },
        execute: async (_req, scope) => {
          const payloadResource = scope.createResource({
            setup: () => ({
              open: () => ({ read: () => 'payload' }),
              dispose: () => { disposedPayload = true; },
            }),
          });
          const subCall = scope.run(
            passingCompiled,
            { payload: carryResources({ aResource: payloadResource }, payloadResource), extra: 5 },
            {},
          );
          const subRes = await subCall;
          // Must discover `targetResCarrier.targetResource` via carried resources and dispose cleanly.
          scope.cancel(subCall);
          reachedPostSubCallCancel = true;
          return { text: subRes.outcome };
        },
      })],
    }));

    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); }, assertions: true });
    const c1 = host1.run(runnerCompiled, {}, {});
    expect(await c1).toEqual({ text: 'CONVERTED-5' });
    host1.cancel(c1);
    host1.close();
    await Promise.allSettled(bg1);

    expect(reachedPostSubCallCancel).toBe(true);
    expect(disposedPayload).toBe(true);
    expect(disposedPassingTarget).toBe(true);

    // (b) Live resource in an outer key (`passCarrier`) omitted by target's `request` is NOT forwarded into target;
    // it stays owned by `passing-bridge`, which fails loudly on exit with unfulfilled resource custody and disposes it.
    let disposedPass = false;
    const leakCompiled = compile(callerWithTargetRes.compose('leak-outer', {
      request: { passCarrier: required, payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const leakRunnerCompiled = compile(runnerSpace.compose('runner-leak', {
      request: {},
      response: { text: required },
      stages: [runnerSpace.stage.terminal({
        name: 'runner-leak',
        response: { text: required },
        execute: async (_req, scope) => {
          const passResource = scope.createResource({
            setup: () => ({
              open: () => ({ read: () => 'pass' }),
              dispose: () => { disposedPass = true; },
            }),
          });
          const payloadResource = scope.createResource({
            setup: () => ({
              open: () => ({ read: () => 'p' }),
              dispose: () => {},
            }),
          });
          const sub = scope.run(
            leakCompiled,
            {
              passCarrier: carryResources({ callerResource: passResource }, passResource),
              payload: carryResources({ aResource: payloadResource }, payloadResource),
              extra: 1,
            },
            {},
          );
          try {
            await sub;
          } finally {
            scope.cancel(sub);
          }
          return { text: 'unreachable' };
        },
      })],
    }));

    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); }, assertions: true });
    const c2 = host2.run(leakRunnerCompiled, {}, {});
    await expect(c2).rejects.toThrow(/Stage "passing-bridge" exited with unfulfilled resource custody/);
    host2.cancel(c2);
    host2.close();
    await Promise.allSettled(bg2);

    expect(disposedPass).toBe(true);

    // Static cross-space branch validation: target-side keys must belong to targetSpace, caller-side keys to callerSpace.
    const _badTargetKey = (): void => {
      // @ts-expect-error `extra` belongs to callerSpace, not targetSpace
      callerSpace.stage.branch({
        name: 'bad-cross-space',
        request: { payload: required },
        to: {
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

    // Static bidirectional cross-space branch soundness: colliding pass-through request or response types fail at `.to()`.
    const _crossSpaceSoundness = (): void => {
      const leftSpace = defineSpace<{ x: string; shadow: number }, { ok: boolean; extra: string }>();
      const rightSpace = defineSpace<{ x: string; shadow: string }, { ok: boolean; extra: number; foreign: boolean }>();

      const bridge = leftSpace.stage.branch({
        name: 'soundness-bridge',
        request: { x: required },
        to: {
          go: {
            space: rightSpace,
            response: { needs: { ok: required } },
          },
        },
        execute: async (req, scope) => await scope.to.go(req),
      });

      const rightReqRequiredShadow = rightSpace.compose('right-req', {
        request: { x: required, shadow: required },
        response: { ok: required },
        stages: [rightSpace.stage.terminal({
          name: 'right-req-shadow',
          request: { x: required, shadow: required },
          response: { ok: required },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightReqOptionalShadow = rightSpace.compose('right-opt', {
        request: { x: required, shadow: optional },
        response: { ok: required },
        stages: [rightSpace.stage.terminal({
          name: 'right-opt-shadow',
          request: { x: required, shadow: optional },
          response: { ok: required },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightResCollidingExtra = rightSpace.compose('right-extra', {
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [rightSpace.stage.terminal({
          name: 'right-res-extra',
          request: { x: required },
          response: { ok: required, extra: required },
          execute: async () => ({ ok: true, extra: 42 }),
        })],
      });

      const rightResForeignKey = rightSpace.compose('right-foreign', {
        request: { x: required },
        response: { ok: required, foreign: required },
        stages: [rightSpace.stage.terminal({
          name: 'right-res-foreign',
          request: { x: required },
          response: { ok: required, foreign: required },
          execute: async () => ({ ok: true, foreign: true }),
        })],
      });

      leftSpace.compose('left-req-collision', {
        request: { x: required, shadow: required },
        response: { ok: required },
        // @ts-expect-error caller `shadow: number` is incompatible with target required `shadow: string`
        stages: [bridge.to({ go: rightReqRequiredShadow })],
      });

      leftSpace.compose('left-opt-collision', {
        request: { x: required, shadow: required },
        response: { ok: required },
        // @ts-expect-error caller `shadow: number` is incompatible with target optional `shadow?: string`
        stages: [bridge.to({ go: rightReqOptionalShadow })],
      });

      leftSpace.compose('left-res-collision', {
        request: { x: required },
        response: { ok: required, extra: required },
        // @ts-expect-error target response `extra: number` is incompatible with caller `extra: string`
        stages: [bridge.to({ go: rightResCollidingExtra })],
      });

      leftSpace.compose('left-foreign-collision', {
        request: { x: required },
        response: { ok: required },
        // @ts-expect-error target response `foreign: boolean` does not exist in caller response space
        stages: [bridge.to({ go: rightResForeignKey })],
      });
    };
    void _crossSpaceSoundness;
  });
});
