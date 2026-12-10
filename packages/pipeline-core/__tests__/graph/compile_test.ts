import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  createHostScope,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  dynamic,
  optional,
  required,
  service,
} from '../../src/index.ts';
import type {
  CompiledPipeline,
  PickSpec,
  Pipeline,
  Resource,
  SpaceBranch,
  SpaceStep,
  SpaceTail,
} from '../../src/index.ts';

describe('Floway pipeline static typing, composition, and whole-graph compilation', () => {
  it('enforces marker derivation, exact key checks, phantom passthrough brands, variance, invariant CompiledPipeline, and extended-space stage composition', async () => {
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

    // @ts-expect-error required key `a` must be provided
    const _missingReq: Derived = { b: 1 };
    // @ts-expect-error explicit undefined is rejected for exact optional property `b`
    const _badUndefined: Derived = { a: 'ok', b: undefined };
    void _missingReq;
    void _badUndefined;

    // Variance checks for Pipeline<in Req, out Res, in S> and sound CompiledPipeline<in out Req, out Res, in S>.
    const narrowPipe = {} as Pipeline<{ a: string }, { out: string; extra: number }, BaseServices>;
    const widenedInputPipe: Pipeline<{ a: string; b: number }, { out: string }, ExtServices> = narrowPipe;
    void widenedInputPipe;

    // @ts-expect-error Pipeline input is contravariant
    const _badNarrowIn: Pipeline<{ a: string }, { out: string }, BaseServices> = {} as Pipeline<{ a: string; b: number }, { out: string }, BaseServices>;
    // @ts-expect-error Pipeline output is covariant
    const _badWidenOut: Pipeline<{ a: string }, { out: string; extra: number }, BaseServices> = {} as Pipeline<{ a: string }, { out: string }, BaseServices>;
    // @ts-expect-error Pipeline services are contravariant
    const _badNarrowSvc: Pipeline<{ a: string }, { out: string }, BaseServices> = {} as Pipeline<{ a: string }, { out: string }, ExtServices>;
    void _badNarrowIn;
    void _badWidenOut;
    void _badNarrowSvc;

    const checkedCompiled = {} as CompiledPipeline<{ a: string }, { out: string; extra: number }, BaseServices>;
    const covOutCompiled: CompiledPipeline<{ a: string }, { out: string }, ExtServices> = checkedCompiled;
    void covOutCompiled;

    // @ts-expect-error CompiledPipeline is invariant in Req and blocks widening to add undeclared keys
    const _badWidenCompiled: CompiledPipeline<{ a: string; undeclared: number }, { out: string }, BaseServices> = checkedCompiled;
    // @ts-expect-error CompiledPipeline is invariant in Req and blocks narrowing to drop required keys
    const _badNarrowCompiled: CompiledPipeline<Record<never, never>, { out: string }, BaseServices> = checkedCompiled;
    void _badWidenCompiled;
    void _badNarrowCompiled;

    // Extended-space stage composition across `Space.extend()`.
    const baseSpace = defineSpace<BaseReq, BaseRes, BaseServices>();
    const extSpace = baseSpace.extend<{ added: boolean }, { extOut: boolean }, ExtServices>();

    // ExactKeySpec rejects unknown keys at compose; Step, Tail, and unbound Branch remain disjoint;
    // phantom passthrough brands detect dropped open-set carriers at compile time.
    const _staticChecks = (): void => {
      const validTail: SpaceTail<BaseReq, BaseRes, BaseServices> = defineTerminal({
        name: 'valid-tail',
        request: { base: required<string>() },
        response: { out: required<string>() },
        execute: async req => ({ out: req.base }),
      });

      const unboundBranch: SpaceBranch<BaseReq, BaseRes, BaseServices> = defineBranch({
        name: 'unbound',
        request: { base: required<string>() },
        to: { go: { response: { needs: { out: required<string>() } } } },
        execute: async (req, scope) => await scope.to.go(req),
      });

      baseSpace.compose('typo-request', {
        // @ts-expect-error `typoReq` is absent from BaseReq
        request: { base: required, typoReq: optional },
        response: { out: required },
        stages: [validTail],
      });
      baseSpace.compose('typo-response', {
        request: { base: required },
        // @ts-expect-error `typoRes` is absent from BaseRes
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

      // Phantom passthrough brands detect dropped open-set carriers on step and branch.
      defineStep({
        name: 'forgot-req-spread',
        request: { needs: { base: required<string>() }, provides: { flag: required<number>() } },
        execute: async (req, scope) => {
          // @ts-expect-error missing [REQUEST_PASSTHROUGH] brand from spreading `...req`
          return await scope.next({ base: req.base, flag: 1 });
        },
      });
      defineStep({
        name: 'forgot-strip-consumed',
        request: { needs: { base: required<string>() }, consumes: ['base'], provides: { flag: required<number>() } },
        execute: async (req, scope) => {
          // @ts-expect-error consumed key `base` must be stripped via destructuring
          return await scope.next({ ...req, flag: 1 });
        },
      });
      defineStep({
        name: 'forgot-res-spread',
        request: { needs: { base: required<string>() } },
        response: { needs: { out: required<string>() }, provides: { out: required<string>() } },
        // @ts-expect-error missing [RESPONSE_PASSTHROUGH] brand from spreading `...res`
        execute: async (req, scope) => {
          const res = await scope.next(req);
          return { out: res.out };
        },
      });
      defineStep({
        name: 'swapped-req-as-res',
        request: { needs: { base: required<string>() } },
        // @ts-expect-error [REQUEST_PASSTHROUGH] is distinct from [RESPONSE_PASSTHROUGH]
        execute: async req => req,
      });
      defineBranch({
        name: 'branch-forgot-req-spread',
        request: { base: required<string>() },
        to: { go: { response: { needs: { out: required<string>() } } } },
        execute: async (req, scope) => {
          // @ts-expect-error missing [REQUEST_PASSTHROUGH] brand on branch target call
          return await scope.to.go({ base: req.base });
        },
      });
    };
    void _staticChecks;

    const baseStage: SpaceStep<BaseReq, BaseRes, BaseServices> = defineStep({
      name: 'base-tagger',
      services: service<BaseServices>(),
      request: {
        needs: { base: required<string>(), flag: optional<number>() },
        provides: { base: required<string>() },
      },
      response: { needs: { out: required<string>() }, provides: { out: required<string>() } },
      execute: async (req, scope) => {
        const res = await scope.next({ ...req, base: `${req.base}:${scope.services.baseSvc}` });
        return { ...res, out: `${res.out}!` };
      },
    });

    // @ts-expect-error extended-only key `added` is absent from BaseReq
    const _badReverseStage: SpaceStep<BaseReq, BaseRes, BaseServices> = defineStep({
      name: 'ext-only',
      request: { needs: { added: required<boolean>() } },
      execute: async (req, scope) => await scope.next(req),
    });
    void _badReverseStage;

    const extTail = defineTerminal({
      name: 'ext-end',
      services: service<ExtServices>(),
      request: { base: required<string>(), added: required<boolean>() },
      response: { out: required<string>(), extOut: required<boolean>() },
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

  it('enforces Space.extend disjointness, directional slice soundness on narrowed keys, exactOptionalPropertyTypes writes, slot/service marker validation, and foreign key rejection at compose', async () => {
    interface BaseReq {
      url: string;
      opt?: number;
    }
    interface BaseRes {
      status: number;
    }
    interface BaseSvc {
      db: string;
    }

    const baseSpace = defineSpace<BaseReq, BaseRes, BaseSvc>();
    const extendedSpace = baseSpace.extend<{ traceId: string }, { durationMs: number }, BaseSvc & { metrics: boolean }>();

    const narrowedSpace = defineSpace<
      { url: 'https://only.example'; opt?: number },
      { outcome: 'fixed' }
    >();

    const readWideUrl = defineStep({
      name: 'read-wide-url',
      request: { needs: { url: required<string>() } },
      execute: async (req, scope) => await scope.next(req),
    });

    const writeExactNarrowUrl = defineStep({
      name: 'write-exact-narrow-url',
      request: { provides: { url: required<'https://only.example'>() } },
      execute: async (req, scope) => await scope.next({ ...req, url: 'https://only.example' }),
    });

    const writeWideUrl = defineStep({
      name: 'write-wide-url',
      request: { provides: { url: required<string>() } },
      execute: async (req, scope) => await scope.next({ ...req, url: 'https://other.example' }),
    });

    const readWideOutcome = defineStep({
      name: 'read-wide-outcome',
      response: { needs: { outcome: required<string>() } },
      execute: async (req, scope) => await scope.next(req),
    });

    const writeWideOutcome = defineStep({
      name: 'write-wide-outcome',
      response: { provides: { outcome: required<string>() } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return { ...res, outcome: 'other' };
      },
    });

    const writeExactOpt = defineStep({
      name: 'write-exact-opt',
      request: { provides: { opt: optional<number>() } },
      execute: async (req, scope) => await scope.next({ ...req, opt: 42 }),
    });

    const writeUndefinedOptional = defineStep({
      name: 'write-undefined-optional',
      request: { provides: { opt: optional<number | undefined>() } },
      execute: async (req, scope) => await scope.next({ ...req, opt: undefined }),
    });

    const writeUndefinedRequired = defineStep({
      name: 'write-undefined-required',
      request: { provides: { opt: required<number | undefined>() } },
      execute: async (req, scope) => await scope.next({ ...req, opt: undefined }),
    });

    const narrowTail = defineTerminal({
      name: 'narrow-tail',
      request: { url: required<string>(), opt: optional<number>() },
      response: { outcome: required<'fixed'>() },
      execute: async () => ({ outcome: 'fixed' as const }),
    });

    // Valid narrowed reads and exact writes compile and execute cleanly.
    const narrowCompiled = compile(narrowedSpace.compose('narrow-valid', {
      request: { url: required, opt: optional },
      response: { outcome: required },
      stages: [readWideUrl, writeExactNarrowUrl, writeExactOpt, readWideOutcome, narrowTail],
    }));
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call = host.run(narrowCompiled, { url: 'https://only.example' }, {});
    expect(await call).toEqual({ outcome: 'fixed' });
    host.cancel(call);
    host.close();

    // Runtime marker validation rejects bare function references in stage declarations and called slots in compose.
    expect(() => defineStep({
      name: 'bare-required-runtime',
      request: { needs: { url: required as unknown as ReturnType<typeof required<string>> } },
      execute: async (req, scope) => await scope.next(req),
    })).toThrow(/Invalid slot marker for key "url" in step "bare-required-runtime"\.request\.needs; call required<T>\(\) or optional<T>\(\)/);

    expect(() => defineStep({
      name: 'bare-optional-runtime',
      request: { provides: { opt: optional as unknown as ReturnType<typeof optional<number>> } },
      execute: async (req, scope) => await scope.next(req),
    })).toThrow(/Invalid slot marker for key "opt" in step "bare-optional-runtime"\.request\.provides; call required<T>\(\) or optional<T>\(\)/);

    expect(() => defineStep({
      name: 'bare-service-runtime',
      services: service as unknown as ReturnType<typeof service<BaseSvc>>,
      execute: async (req, scope) => await scope.next(req),
    })).toThrow(/Invalid services marker in step "bare-service-runtime"\.services; call service<S>\(\)/);

    expect(() => baseSpace.compose('called-slot-in-compose', {
      request: { url: required<string>() as unknown as typeof required },
      response: { status: required },
      stages: [defineTerminal({
        name: 'base-tail',
        request: { url: required<string>() },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      })],
    })).toThrow(/Invalid presence marker for key "url"/);

    // Static space-extension, directional slice, and marker checks.
    const _sliceSoundnessStatic = (): void => {
      // Space.extend rejects overlapping request keys, overlapping response keys, and incompatible services.
      // @ts-expect-error overlapping request key `url` is rejected by Space.extend
      baseSpace.extend<{ url: string }>();
      // @ts-expect-error overlapping request key `opt` with changed type is rejected by Space.extend
      baseSpace.extend<{ opt: string }>();
      // @ts-expect-error overlapping response key `status` is rejected by Space.extend
      baseSpace.extend<Record<never, never>, { status: string }>();
      // @ts-expect-error service extension must be assignable to BaseSvc
      baseSpace.extend<Record<never, never>, Record<never, never>, { other: number }>();

      const extTail = defineTerminal({
        name: 'ext-tail',
        services: service<BaseSvc & { metrics: boolean }>(),
        request: { url: required<string>(), traceId: required<string>() },
        response: { status: required<number>(), durationMs: required<number>() },
        execute: async () => ({ status: 200, durationMs: 5 }),
      });
      extendedSpace.compose('extended-valid', {
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        stages: [readWideUrl, extTail],
      });

      // Writing wider string into narrowed space keys fails at compose.
      narrowedSpace.compose('narrow-write-req-fail', {
        request: { url: required },
        response: { outcome: required },
        // @ts-expect-error `string` write exceeds narrowed `url: 'https://only.example'`
        stages: [writeWideUrl, narrowTail],
      });
      narrowedSpace.compose('narrow-write-res-fail', {
        request: { url: required },
        response: { outcome: required },
        // @ts-expect-error `string` write exceeds narrowed `outcome: 'fixed'`
        stages: [writeWideOutcome, narrowTail],
      });

      // Exact optional property writes reject `number | undefined` into `opt?: number`.
      narrowedSpace.compose('exact-opt-undefined-optional-fail', {
        request: { url: required, opt: optional },
        response: { outcome: required },
        // @ts-expect-error `number | undefined` violates exact optional property `opt?: number`
        stages: [writeUndefinedOptional, narrowTail],
      });
      narrowedSpace.compose('exact-opt-undefined-required-fail', {
        request: { url: required, opt: optional },
        response: { outcome: required },
        // @ts-expect-error `number | undefined` violates exact optional property `opt?: number`
        stages: [writeUndefinedRequired, narrowTail],
      });

      // Bare `required` / `optional` / `service` fail immediately at stage definition.
      defineStep({
        name: 'bare-required-static',
        // @ts-expect-error stage slots require calling required<T>()
        request: { needs: { url: required } },
        execute: async (req, scope) => await scope.next(req),
      });
      defineTerminal({
        name: 'bare-optional-static',
        // @ts-expect-error stage slots require calling optional<T>()
        request: { opt: optional },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      });
      defineStep({
        name: 'bare-service-static',
        // @ts-expect-error stage services require calling service<S>()
        services: service,
        execute: async (req, scope) => await scope.next(req),
      });

      // Omitting `<T>` on `required()` / `optional()` or `<S>` on `service()` produces MissingTypeArg and fails at compose.
      const baseTail = defineTerminal({
        name: 'base-tail',
        request: { url: required<string>() },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      });
      const missingReqRead = defineStep({
        name: 'missing-req-read',
        request: { needs: { url: required() } },
        execute: async (req, scope) => await scope.next(req),
      });
      const missingReqWrite = defineStep({
        name: 'missing-req-write',
        request: { provides: { url: required() } },
        execute: async (req, scope) => await scope.next(req as never),
      });
      const missingOptArg = defineStep({
        name: 'missing-opt-arg',
        request: { needs: { opt: optional() } },
        execute: async (req, scope) => await scope.next(req),
      });
      const missingSvcArg = defineStep({
        name: 'missing-svc-arg',
        services: service(),
        execute: async (req, scope) => await scope.next(req),
      });

      baseSpace.compose('missing-req-read-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `required()` fails at compose
        stages: [missingReqRead, baseTail],
      });
      baseSpace.compose('missing-req-write-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `required()` write fails at compose
        stages: [missingReqWrite, baseTail],
      });
      baseSpace.compose('missing-opt-arg-compose', {
        request: { url: required, opt: optional },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `optional()` fails at compose
        stages: [missingOptArg, baseTail],
      });
      baseSpace.compose('missing-svc-arg-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `service()` fails at compose
        stages: [missingSvcArg, baseTail],
      });

      // Foreign read, write, consumed, and shortCircuit keys fail at compose.
      const foreignReadStep = defineStep({
        name: 'foreign-read',
        request: { needs: { ghost: required<string>() } },
        execute: async (req, scope) => await scope.next(req),
      });
      const foreignWriteStep = defineStep({
        name: 'foreign-write',
        request: { provides: { ghost: required<string>() } },
        execute: async (req, scope) => await scope.next({ ...req, ghost: 'x' }),
      });
      const foreignConsumeStep = defineStep({
        name: 'foreign-consume',
        request: { consumes: ['ghost'] },
        execute: async (req, scope) => await scope.next(req),
      });
      const foreignResReadStep = defineStep({
        name: 'foreign-res-read',
        response: { needs: { ghostRes: required<string>() } },
        execute: async (req, scope) => await scope.next(req),
      });
      const foreignResWriteStep = defineStep({
        name: 'foreign-res-write',
        response: { provides: { ghostRes: required<string>() } },
        execute: async (req, scope) => ({ ...(await scope.next(req)), ghostRes: 'x' }),
      });
      const foreignResConsumeStep = defineStep({
        name: 'foreign-res-consume',
        response: { consumes: ['ghostRes'] },
        execute: async (req, scope) => await scope.next(req),
      });
      const foreignShortCircuitStep = defineStep({
        name: 'foreign-short-circuit',
        shortCircuit: { ghostRes: required<string>() },
        execute: async (req, scope) => await scope.next(req),
      });
      const foreignReqTail = defineTerminal({
        name: 'foreign-req-tail',
        request: { ghost: required<string>() },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      });
      const foreignResTail = defineTerminal({
        name: 'foreign-res-tail',
        request: { url: required<string>() },
        response: { ghostRes: required<string>() },
        execute: async () => ({ ghostRes: 'x' }),
      });

      baseSpace.compose('foreign-read-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign read key `ghost` is absent from BaseReq
        stages: [foreignReadStep, baseTail],
      });
      baseSpace.compose('foreign-write-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign write key `ghost` is absent from BaseReq
        stages: [foreignWriteStep, baseTail],
      });
      baseSpace.compose('foreign-consume-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign consumed key `ghost` is absent from BaseReq
        stages: [foreignConsumeStep, baseTail],
      });
      baseSpace.compose('foreign-res-read-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response read key `ghostRes` is absent from BaseRes
        stages: [foreignResReadStep, baseTail],
      });
      baseSpace.compose('foreign-res-write-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response write key `ghostRes` is absent from BaseRes
        stages: [foreignResWriteStep, baseTail],
      });
      baseSpace.compose('foreign-res-consume-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response consumed key `ghostRes` is absent from BaseRes
        stages: [foreignResConsumeStep, baseTail],
      });
      baseSpace.compose('foreign-short-circuit-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign shortCircuit key `ghostRes` is absent from BaseRes
        stages: [foreignShortCircuitStep, baseTail],
      });
      baseSpace.compose('foreign-req-tail-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign terminal request key `ghost` is absent from BaseReq
        stages: [foreignReqTail],
      });
      baseSpace.compose('foreign-res-tail-compose', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign terminal response key `ghostRes` is absent from BaseRes
        stages: [foreignResTail],
      });

      // Disjoint response.provides and shortCircuit writes must both fit the Space (union, not never-collapsing intersection).
      const conflictingShortCircuitStep = defineStep({
        name: 'conflicting-short-circuit',
        response: {
          needs: { status: required<number>() },
          provides: { status: required<number>() },
        },
        shortCircuit: {
          status: required<string>(),
        },
        execute: async (req, scope) => {
          const res = await scope.next(req);
          return { ...res, status: res.status + 1 };
        },
      });
      const boolStatusSpace = defineSpace<{ url: string }, { status: boolean }>();
      const boolStatusTail = defineTerminal({
        name: 'bool-tail',
        request: { url: required<string>() },
        response: { status: required<boolean>() },
        execute: async () => ({ status: true }),
      });
      boolStatusSpace.compose('disjoint-res-write-collision', {
        request: { url: required },
        response: { status: required },
        // @ts-expect-error disjoint `number | string` response writes are incompatible with `boolean`
        stages: [conflictingShortCircuitStep, boolStatusTail],
      });
    };
    void _sliceSoundnessStatic;
  });

  it('validates pipeline shape at compose time and checks consumption order, unavailable consumes, required needs, shortCircuit arms, and response keys at compile time', () => {
    const space = defineSpace<
      { raw: string; parsed: number; headers: string; optHint: string },
      { http: number; outcome: string; model: string; temp: number }
    >();

    const consumeRaw = defineStep({
      name: 'consume-raw',
      request: {
        needs: { raw: required<string>() },
        provides: { parsed: required<number>() },
        consumes: ['raw'],
      },
      execute: async (req, scope) => {
        const { raw, ...rest } = req;
        return await scope.next({ ...rest, parsed: raw.length });
      },
    });

    const readRawAgain = defineTerminal({
      name: 'read-raw-again',
      request: { raw: optional<string>() },
      response: { http: required<number>(), outcome: required<string>() },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });

    const reprovideRaw = defineStep({
      name: 'reprovide-raw',
      request: {
        needs: { parsed: required<number>() },
        provides: { raw: required<string>() },
      },
      execute: async (req, scope) => await scope.next({ ...req, raw: String(req.parsed) }),
    });

    // Empty pipeline name and unbound branch rejected structurally at compose.
    expect(() => space.compose('   ', {
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/non-empty pipeline name/);

    const unbound = defineBranch({
      name: 'unbound-at-runtime',
      to: { go: { response: { needs: { http: required<number>(), outcome: required<string>() } } } },
      execute: async (req, scope) => await scope.to.go(req),
    });
    expect(() => space.compose('missing-to', {
      request: {},
      response: { http: required, outcome: required },
      stages: [unbound as unknown as typeof readRawAgain],
    })).toThrow(/must be bound with \.to\(targets\)/);

    // Consumed key needed again throws synchronously at compile, citing pipeline name.
    expect(() => compile(space.compose('bad-consume-order', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [consumeRaw, readRawAgain],
    }))).toThrow(/Pipeline "bad-consume-order".*consumed and not re-provided/);

    // Consuming an unavailable key throws synchronously at compile.
    const consumeUnavailableReq = defineStep({
      name: 'consume-unavailable-req',
      request: { consumes: ['optHint'] },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unavailable-req-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeUnavailableReq, readRawAgain],
    }))).toThrow(/consumes key "optHint", which is unavailable/);

    const consumeUnavailableRes = defineStep({
      name: 'consume-unavailable-res',
      response: { consumes: ['temp'] },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unavailable-res-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeUnavailableRes, readRawAgain],
    }))).toThrow(/consumes key "temp", which is unavailable/);

    // Consuming an optional-needed response key across a shortCircuit arm that omits it succeeds,
    // while double-consuming it fails.
    const consumeOptionalModel = defineStep({
      name: 'consume-optional-model',
      response: {
        needs: { http: required<number>(), outcome: required<string>(), model: optional<string>() },
        consumes: ['model'],
      },
      execute: async (req, scope) => {
        const { model: _m, ...rest } = await scope.next(req);
        return rest;
      },
    });
    const innerShortCircuit = defineStep({
      name: 'inner-short-circuit',
      shortCircuit: { http: required<number>(), outcome: required<string>() },
      execute: async (req, scope) => await scope.next(req),
    });
    const tailWithOptionalModel = defineTerminal({
      name: 'tail-with-model',
      response: { http: required<number>(), outcome: required<string>(), model: optional<string>() },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => compile(space.compose('optional-res-consume-ok', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalModel, innerShortCircuit, tailWithOptionalModel],
    }))).not.toThrow();
    expect(() => compile(space.compose('optional-res-double-consume', {
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalModel, consumeOptionalModel, tailWithOptionalModel],
    }))).toThrow(/consumed and not re-provided/);

    // Re-provided before later need succeeds.
    expect(() => compile(space.compose('reprovided', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [consumeRaw, reprovideRaw, readRawAgain],
    }))).not.toThrow();

    // Missing required key in request throws synchronously at compile.
    const needsParsed = defineTerminal({
      name: 'needs-parsed',
      request: { parsed: required<number>() },
      response: { http: required<number>(), outcome: required<string>() },
      execute: async () => ({ http: 200, outcome: 'ok' }),
    });
    expect(() => compile(space.compose('missing-parsed', {
      request: { raw: required },
      response: { http: required, outcome: required },
      stages: [needsParsed],
    }))).toThrow(/Pipeline "missing-parsed".*requires request key "parsed"/);

    // Unified upstream pattern: request declares unused required headers, response declares optional model omitted by terminal and shortCircuit.
    const authRetry = defineStep({
      name: 'auth-retry',
      request: { needs: { parsed: required<number>(), optHint: optional<string>() } },
      shortCircuit: { http: required<number>(), outcome: required<string>() },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(space.compose('unified-upstream', {
      request: { headers: required, parsed: required },
      response: { http: required, outcome: required, model: optional },
      stages: [authRetry, needsParsed],
    }))).not.toThrow();

    // ShortCircuit omitting a surrounding stage's required response key throws synchronously at compile.
    const outerNeedsTemp = defineStep({
      name: 'outer-needs-temp',
      response: { needs: { temp: required<number>() }, consumes: ['temp'] },
      execute: async (req, scope) => {
        const { temp: _t, ...rest } = await scope.next(req);
        return rest;
      },
    });
    const innerMissingTemp = defineStep({
      name: 'inner-missing-temp',
      shortCircuit: { http: required<number>(), outcome: required<string>() },
      execute: async (req, scope) => await scope.next(req),
    });
    const tailWithTemp = defineTerminal({
      name: 'tail-with-temp',
      response: { http: required<number>(), outcome: required<string>(), temp: required<number>() },
      execute: async () => ({ http: 200, outcome: 'ok', temp: 1 }),
    });
    expect(() => compile(space.compose('missing-temp-arm', {
      request: {},
      response: { http: required, outcome: required },
      stages: [outerNeedsTemp, innerMissingTemp, tailWithTemp],
    }))).toThrow(/Pipeline "missing-temp-arm".*requires response key "temp"/);

    // Undeclared response key escaping to pipeline response throws synchronously at compile.
    expect(() => compile(space.compose('escaping-temp', {
      request: {},
      response: { http: required, outcome: required },
      stages: [tailWithTemp],
    }))).toThrow(/Pipeline "escaping-temp".*undeclared response key "temp"/);
  });

  it('supports mutually recursive thunk branch targets and immutable reuse of dynamic(edge) branches including {}', async () => {
    const space = defineSpace<{ hops: number; provider: string }, { result: string }>();

    const finish = defineTerminal({
      name: 'finish',
      request: { hops: required<number>() },
      response: { result: required<string>() },
      execute: async req => ({ result: `done:${req.hops}` }),
    });

    const bounceA = defineBranch({
      name: 'bounce-a',
      request: { hops: required<number>() },
      to: {
        toB: {
          request: { provides: { hops: required<number>() } },
          response: { needs: { result: required<string>() } },
        },
        done: { response: { needs: { result: required<string>() } } },
      },
      execute: async (req, scope) => {
        if (req.hops <= 0) return await scope.to.done(req);
        return await scope.to.toB({ ...req, hops: req.hops - 1 });
      },
    });

    const bounceB = defineBranch({
      name: 'bounce-b',
      request: { hops: required<number>() },
      to: {
        toA: {
          request: { provides: { hops: required<number>() } },
          response: { needs: { result: required<string>() } },
        },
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

    // Dynamic homogeneous map reused across both empty `{}` and populated bindings while keeping `router` immutable.
    const router = defineBranch({
      name: 'dynamic-router',
      request: { provider: required<string>(), hops: required<number>() },
      shortCircuit: { result: required<string>() },
      to: dynamic({
        request: { consumes: ['provider'] },
        response: { needs: { result: required<string>() } },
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

  it('shallow-projects requests at branch boundaries so outer keys remain isolated from target pipelines', async () => {
    const outerSpace = defineSpace<{ x: number; shadow: number }, { observedShadow: string; ok: boolean }>();
    const innerSpace = defineSpace<{ x: number; shadow: string }, { observedShadow: string; ok: boolean }>();

    const leafWithOptionalShadow = innerSpace.compose('leaf-opt-shadow', {
      request: { x: required, shadow: optional },
      response: { observedShadow: required, ok: required },
      stages: [defineTerminal({
        name: 'leaf',
        request: { x: required<number>(), shadow: optional<string>() },
        response: { observedShadow: required<string>(), ok: required<boolean>() },
        execute: async req => ({
          observedShadow: Object.hasOwn(req, 'shadow') ? `present:${req.shadow}` : 'absent',
          ok: req.x === 42,
        }),
      })],
    });

    const innerForward = defineBranch({
      name: 'inner-forward',
      request: { x: required<number>() },
      to: { next: { response: { needs: { observedShadow: required<string>(), ok: required<boolean>() } } } },
      execute: async (req, scope) => await scope.to.next(req),
    });

    const middleOmitsShadow = innerSpace.compose('middle-omits-shadow', {
      request: { x: required },
      response: { observedShadow: required, ok: required },
      stages: [innerForward.to({ next: leafWithOptionalShadow })],
    });

    const outerForward = defineBranch({
      name: 'outer-forward',
      request: { x: required<number>() },
      to: {
        next: {
          response: { needs: { observedShadow: required<string>(), ok: required<boolean>() } },
        },
      },
      execute: async (req, scope) => await scope.to.next(req),
    });

    // Outer carries `shadow: number`; middle omits `shadow`; leaf declares `shadow?: string`.
    // Boundary projection drops `shadow` entering middle, so leaf observes `shadow` as absent.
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

    const callerSpace = defineSpace<CallerReq, CallerRes>();
    const callerWithTargetRes = callerSpace.extend<Record<never, never>, { targetResCarrier: TargetCarrier }>();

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
      stages: [defineTerminal({
        name: 'target-passing',
        request: { payload: required<{ plainText: string }>() },
        response: {
          outcome: required<{ text: string }>(),
          targetResCarrier: required<TargetCarrier>(),
        },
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

    const passingBridge = defineBranch({
      name: 'passing-bridge',
      request: {
        payload: required<{ aResource: Resource<{ read: () => string }> }>(),
        extra: required<number>(),
      },
      to: {
        toTarget: {
          request: {
            consumes: ['payload', 'extra'],
            provides: { payload: required<{ plainText: string }>() },
          },
          response: {
            needs: { outcome: required<{ text: string }>() },
            consumes: ['outcome'],
            provides: { outcome: required<string>() },
          },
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

    const passingCompiled = compile(callerWithTargetRes.compose('passing-outer', {
      request: { payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const runnerSpace = defineSpace<Record<never, never>, { text: string }>();
    const runnerCompiled = compile(runnerSpace.compose('runner-passing', {
      request: {},
      response: { text: required },
      stages: [defineTerminal({
        name: 'runner-passing',
        response: { text: required<string>() },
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

    // (b) Live resource in an outer key (`passCarrier`) omitted by target's `request` stays owned by
    // `passing-bridge`, which fails loudly on exit with unfulfilled resource custody and disposes it.
    let disposedPass = false;
    const leakCompiled = compile(callerWithTargetRes.compose('leak-outer', {
      request: { passCarrier: required, payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const leakRunnerCompiled = compile(runnerSpace.compose('runner-leak', {
      request: {},
      response: { text: required },
      stages: [defineTerminal({
        name: 'runner-leak',
        response: { text: required<string>() },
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

    // Static bidirectional cross-space branch soundness across slice-typed branch edges:
    // invisible pass-through request/response keys propagate soundly to `compose()`,
    // while incompatible targets and consumed-required targets fail at `.to()`.
    const _crossSpaceSoundness = (): void => {
      const leftSpace = defineSpace<{ x: string; shadow: number }, { ok: boolean; extra: string }>();
      const rightSpace = defineSpace<{ x: string; shadow: string; onlyRight: boolean }, { ok: boolean; extra: number; foreign: boolean }>();

      const bridge = defineBranch({
        name: 'soundness-bridge',
        request: { x: required<string>() },
        to: {
          go: {
            response: { needs: { ok: required<boolean>() } },
          },
        },
        execute: async (req, scope) => await scope.to.go(req),
      });

      const rightReqRequiredShadow = rightSpace.compose('right-req', {
        request: { x: required, shadow: required },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-req-shadow',
          request: { x: required<string>(), shadow: required<string>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightReqOptionalShadow = rightSpace.compose('right-opt', {
        request: { x: required, shadow: optional },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-opt-shadow',
          request: { x: required<string>(), shadow: optional<string>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightReqOnlyRight = rightSpace.compose('right-only-right', {
        request: { x: required, onlyRight: required },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-only-right-tail',
          request: { x: required<string>(), onlyRight: required<boolean>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightResCollidingExtra = rightSpace.compose('right-extra', {
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [defineTerminal({
          name: 'right-res-extra',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), extra: required<number>() },
          execute: async () => ({ ok: true, extra: 42 }),
        })],
      });

      const rightResForeignKey = rightSpace.compose('right-foreign', {
        request: { x: required },
        response: { ok: required, foreign: required },
        stages: [defineTerminal({
          name: 'right-res-foreign',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), foreign: required<boolean>() },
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

      leftSpace.compose('left-missing-target-req-key', {
        request: { x: required },
        response: { ok: required },
        // @ts-expect-error target required `onlyRight: boolean` is absent from leftSpace
        stages: [bridge.to({ go: rightReqOnlyRight })],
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
        // @ts-expect-error target response `foreign: boolean` is absent from caller response space
        stages: [bridge.to({ go: rightResForeignKey })],
      });

      // Incompatible edge-provided type vs target request, and consumed-required target rejection at `.to()`.
      const providesBadShadowBranch = defineBranch({
        name: 'provides-bad-shadow',
        request: { x: required<string>() },
        to: {
          go: {
            request: { provides: { shadow: required<number>() } },
            response: { needs: { ok: required<boolean>() } },
          },
        },
        execute: async (req, scope) => await scope.to.go({ ...req, shadow: 123 }),
      });
      // @ts-expect-error edge provides `shadow: number` while target expects `shadow: string`
      providesBadShadowBranch.to({ go: rightReqRequiredShadow });

      const consumesRequiredXBranch = defineBranch({
        name: 'consumes-required-x',
        request: { x: required<string>() },
        to: {
          go: {
            request: { consumes: ['x'] },
            response: { needs: { ok: required<boolean>() } },
          },
        },
        execute: async (req, scope) => {
          const { x: _x, ...rest } = req;
          return await scope.to.go(rest);
        },
      });
      // @ts-expect-error edge consumes `x` while target requires `x: string`
      consumesRequiredXBranch.to({ go: rightReqRequiredShadow });

      // Incompatible target response vs edge response.needs fails at `.to()`.
      const wrongResTarget = defineSpace<{ x: string }, { ok: string }>().compose('wrong-res-target', {
        request: { x: required },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'wrong-res-tail',
          request: { x: required<string>() },
          response: { ok: required<string>() },
          execute: async () => ({ ok: 'yes' }),
        })],
      });
      // @ts-expect-error target response `ok: string` is incompatible with edge `response.needs.ok: boolean`
      bridge.to({ go: wrongResTarget });

      // Multi-edge static branch with disjoint response writes must reject spaces incompatible with any arm.
      const multiEdgeBranch = defineBranch({
        name: 'multi-edge-disjoint',
        request: { x: required<string>() },
        to: {
          a: { response: { needs: { ok: required<boolean>() } } },
          b: { response: { needs: { ok: required<boolean>() } } },
        },
        execute: async (req, scope) => await scope.to.a(req),
      });
      const numExtraPipe = defineSpace<{ x: string }, { ok: boolean; extra: number }>().compose('num-extra', {
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [defineTerminal({
          name: 'num-extra-tail',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), extra: required<number>() },
          execute: async () => ({ ok: true, extra: 1 }),
        })],
      });
      const strExtraPipe = defineSpace<{ x: string }, { ok: boolean; extra: string }>().compose('str-extra', {
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [defineTerminal({
          name: 'str-extra-tail',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), extra: required<string>() },
          execute: async () => ({ ok: true, extra: 'ok' }),
        })],
      });
      const boolExtraSpace = defineSpace<{ x: string }, { ok: boolean; extra: boolean }>();
      boolExtraSpace.compose('multi-edge-disjoint-bad', {
        request: { x: required },
        response: { ok: required, extra: required },
        // @ts-expect-error `number | string` target response `extra` cannot compose into `boolean`
        stages: [multiEdgeBranch.to({ a: numExtraPipe, b: strExtraPipe })],
      });

      // Dynamic branch with union target responses must check every union arm's keys and types.
      const dynamicBridge = defineBranch({
        name: 'dynamic-union-bridge',
        request: { x: required<string>() },
        to: dynamic({ response: { needs: { ok: required<boolean>() } } }),
        execute: async (req, scope) => await scope.to.any!(req),
      });
      const unionTargets = {} as Readonly<Record<string,
        | Pipeline<{ x: string }, { ok: boolean; extra: number }, unknown>
        | Pipeline<{ x: string }, { ok: boolean; foreign: boolean }, unknown>
      >>;
      leftSpace.compose('dynamic-union-bad', {
        request: { x: required },
        response: { ok: required, extra: required },
        // @ts-expect-error union target arms carry colliding `extra: number` and foreign `foreign: boolean`
        stages: [dynamicBridge.to(unionTargets)],
      });
    };
    void _crossSpaceSoundness;
  });
});
