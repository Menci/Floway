import { describe, expect, it } from 'vitest';

import type { Resource } from '../../../src/core/resource.ts';
import { createScopedResource } from '../../../src/core/runtime/host.ts';
import {
  carryResources,
  compile,
  compose,
  createHostScope,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  dynamic,
  optional,
  required,
  service,
} from '../../../src/index.ts';
import type {
  CompiledPipeline,
  PickSpec,
  Pipeline,
  SpaceBranch,
  SpaceStep,
  SpaceTail,
  TypedKeySpec,
} from '../../../src/index.ts';

describe('Floway pipeline static typing, composition, and whole-graph compilation', () => {
  it('enforces marker derivation, exact key checks, phantom passthrough brands, variance, invariant CompiledPipeline, and multi-space stage composition', async () => {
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

    // Multi-space stage composition across disjoint Space tokens.
    const baseSpace = defineSpace<BaseReq, BaseRes, BaseServices>();
    const extraSpace = defineSpace<{ added: boolean }, { extOut: boolean }, { extSvc: number }>();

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

      compose({
        name: 'typo-request',
        spaces: [baseSpace],
        // @ts-expect-error `typoReq` is absent from BaseReq
        request: { base: required, typoReq: optional },
        response: { out: required },
        stages: [validTail],
      });
      compose({
        name: 'typo-response',
        spaces: [baseSpace],
        request: { base: required },
        // @ts-expect-error `typoRes` is absent from BaseRes
        response: { out: required, typoRes: optional },
        stages: [validTail],
      });
      compose({
        name: 'unbound-branch',
        spaces: [baseSpace],
        request: { base: required },
        response: { out: required },
        // @ts-expect-error unbound branch must be bound with .to(targets) before compose
        stages: [unboundBranch],
      });
      compose({
        name: 'empty-stages',
        spaces: [baseSpace],
        request: { base: required },
        response: { out: required },
        // @ts-expect-error stages must end with a Tail
        stages: [],
      });
      compose({
        name: 'empty-spaces',
        // @ts-expect-error spaces must contain at least one Space
        spaces: [],
        request: {},
        response: {},
        stages: [defineTerminal({
          name: 'empty-tail',
          response: {},
          execute: async () => ({}),
        })],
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

    const extraOnlyStage = defineStep({
      name: 'extra-tagger',
      services: service<{ extSvc: number }>(),
      request: { needs: { added: required<boolean>() } },
      response: { needs: { extOut: required<boolean>() }, provides: { extOut: required<boolean>() } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return { ...res, extOut: res.extOut && scope.services.extSvc > 0 };
      },
    });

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

    const extCompiled = compile(compose({
      name: 'multi-space-demo',
      spaces: [baseSpace, extraSpace],
      request: { base: required, added: required },
      response: { out: required, extOut: required },
      stages: [baseStage, extraOnlyStage, extTail],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const _checkMultiSpaceServices = (h: typeof host): void => {
      // @ts-expect-error composed pipeline intersects Services across all spaces (`extSvc` is required)
      void h.run(extCompiled, { base: 'hi', added: true }, { baseSvc: 'B' });
      // @ts-expect-error composed pipeline intersects Services across all spaces (`baseSvc` is required)
      void h.run(extCompiled, { base: 'hi', added: true }, { extSvc: 7 });
    };
    void _checkMultiSpaceServices;

    const call = host.run(extCompiled, { base: 'hi', added: true }, { baseSvc: 'B', extSvc: 7 });
    const res = await call;
    host.cancel(call);
    host.close();

    expect(res).toEqual({ out: 'hi:B:7!', extOut: true });
  });

  it('enforces multi-space disjointness, service intersection, directional slice soundness on narrowed keys, exactOptionalPropertyTypes writes, slot/service marker validation, and foreign key rejection at compose', async () => {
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
    const traceSpace = defineSpace<{ traceId: string }, { durationMs: number }, { metrics: boolean }>();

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
    const narrowCompiled = compile(compose({
      name: 'narrow-valid',
      spaces: [narrowedSpace],
      request: { url: required, opt: optional },
      response: { outcome: required },
      stages: [readWideUrl, writeExactNarrowUrl, writeExactOpt, readWideOutcome, narrowTail],
    }));
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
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

    expect(() => compose({
      name: 'called-slot-in-compose',
      spaces: [baseSpace],
      request: { url: required<string>() as unknown as typeof required },
      response: { status: required },
      stages: [defineTerminal({
        name: 'base-tail',
        request: { url: required<string>() },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      })],
    })).toThrow(/Invalid presence marker for key "url"/);

    // Static multi-space composition, directional slice, and marker checks.
    const _sliceSoundnessStatic = (): void => {
      const baseTail = defineTerminal({
        name: 'base-tail',
        request: { url: required<string>() },
        response: { status: required<number>() },
        execute: async () => ({ status: 200 }),
      });
      const noStatusTail = defineTerminal({
        name: 'no-status-tail',
        request: { url: required<string>() },
        response: {},
        execute: async () => ({}),
      });
      const metricsOnlyStep = defineStep({
        name: 'metrics-only-step',
        services: service<{ metrics: boolean }>(),
        execute: async (req, scope) => await scope.next(req),
      });
      const extTail = defineTerminal({
        name: 'ext-tail',
        services: service<BaseSvc & { metrics: boolean }>(),
        request: { url: required<string>(), traceId: required<string>() },
        response: { status: required<number>(), durationMs: required<number>() },
        execute: async () => ({ status: 200, durationMs: 5 }),
      });

      // Disjoint multi-space composition merges Req/Res and intersects Services across spaces.
      compose({
        name: 'multi-space-valid',
        spaces: [baseSpace, traceSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        stages: [readWideUrl, metricsOnlyStep, extTail],
      });

      // Overlapping request or response keys across composed spaces fail at compose.
      const dupReqSameSpace = defineSpace<{ url: string }>();
      const dupReqDiffSpace = defineSpace<{ opt: string }>();
      const dupResSameSpace = defineSpace<Record<never, never>, { status: number }>();
      const dupResDiffSpace = defineSpace<Record<never, never>, { status: string }>();

      compose({
        name: 'dup-req-same',
        // @ts-expect-error overlapping request key `url` across composed spaces
        spaces: [baseSpace, dupReqSameSpace],
        request: { url: required },
        response: { status: required },
        stages: [baseTail],
      });
      compose({
        name: 'dup-req-diff',
        // @ts-expect-error overlapping request key `opt` with changed type across composed spaces
        spaces: [baseSpace, dupReqDiffSpace],
        request: { url: required },
        response: { status: required },
        stages: [baseTail],
      });
      compose({
        name: 'dup-req-non-adjacent',
        // @ts-expect-error pairwise request key overlap across non-adjacent spaces
        spaces: [baseSpace, traceSpace, dupReqSameSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        stages: [extTail],
      });
      compose({
        name: 'dup-res-same',
        // @ts-expect-error overlapping response key `status` across composed spaces
        spaces: [baseSpace, dupResSameSpace],
        request: { url: required },
        response: { status: required },
        stages: [baseTail],
      });
      compose({
        name: 'dup-res-diff',
        // @ts-expect-error overlapping response key `status` with changed type across composed spaces
        spaces: [baseSpace, dupResDiffSpace],
        request: { url: required },
        response: {},
        stages: [noStatusTail],
      });
      compose({
        name: 'dup-res-non-adjacent',
        // @ts-expect-error pairwise response key overlap across non-adjacent spaces
        spaces: [baseSpace, traceSpace, dupResSameSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        stages: [extTail],
      });

      // Stage requiring a service not provided by any composed space fails at compose.
      const missingSvcStep = defineStep({
        name: 'missing-svc-step',
        services: service<{ cache: string }>(),
        execute: async (req, scope) => await scope.next(req),
      });
      const missingSvcTail = defineTerminal({
        name: 'missing-svc-tail',
        services: service<BaseSvc & { metrics: boolean; cache: string }>(),
        request: { url: required<string>(), traceId: required<string>() },
        response: { status: required<number>(), durationMs: required<number>() },
        execute: async () => ({ status: 200, durationMs: 5 }),
      });
      compose({
        name: 'single-space-missing-svc',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error service `metrics` is not provided by baseSpace alone
        stages: [metricsOnlyStep, baseTail],
      });
      compose({
        name: 'multi-space-missing-svc-step',
        spaces: [baseSpace, traceSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        // @ts-expect-error service `cache` is not provided by any composed space
        stages: [missingSvcStep, extTail],
      });
      compose({
        name: 'multi-space-missing-svc-tail',
        spaces: [baseSpace, traceSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        // @ts-expect-error service `cache` is not provided by any composed space
        stages: [missingSvcTail],
      });

      // Writing wider string into narrowed space keys fails at compose.
      compose({
        name: 'narrow-write-req-fail',
        spaces: [narrowedSpace],
        request: { url: required },
        response: { outcome: required },
        // @ts-expect-error `string` write exceeds narrowed `url: 'https://only.example'`
        stages: [writeWideUrl, narrowTail],
      });
      compose({
        name: 'narrow-write-res-fail',
        spaces: [narrowedSpace],
        request: { url: required },
        response: { outcome: required },
        // @ts-expect-error `string` write exceeds narrowed `outcome: 'fixed'`
        stages: [writeWideOutcome, narrowTail],
      });

      // Exact optional property writes reject `number | undefined` into `opt?: number` (both single-space and multi-space).
      compose({
        name: 'exact-opt-undefined-optional-fail',
        spaces: [narrowedSpace],
        request: { url: required, opt: optional },
        response: { outcome: required },
        // @ts-expect-error `number | undefined` violates exact optional property `opt?: number`
        stages: [writeUndefinedOptional, narrowTail],
      });
      compose({
        name: 'exact-opt-undefined-multi-space-fail',
        spaces: [baseSpace, traceSpace],
        request: { url: required, opt: optional, traceId: required },
        response: { status: required, durationMs: required },
        // @ts-expect-error `number | undefined` violates exact optional property `opt?: number` across merged spaces
        stages: [writeUndefinedOptional, extTail],
      });
      compose({
        name: 'exact-opt-undefined-required-fail',
        spaces: [narrowedSpace],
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

      compose({
        name: 'missing-req-read-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `required()` fails at compose
        stages: [missingReqRead, baseTail],
      });
      compose({
        name: 'missing-req-write-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `required()` write fails at compose
        stages: [missingReqWrite, baseTail],
      });
      compose({
        name: 'missing-opt-arg-compose',
        spaces: [baseSpace],
        request: { url: required, opt: optional },
        response: { status: required },
        // @ts-expect-error MissingTypeArg from `optional()` fails at compose
        stages: [missingOptArg, baseTail],
      });
      compose({
        name: 'missing-svc-arg-compose',
        spaces: [baseSpace],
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

      compose({
        name: 'multi-space-foreign-read-compose',
        spaces: [baseSpace, traceSpace],
        request: { url: required, traceId: required },
        response: { status: required, durationMs: required },
        // @ts-expect-error foreign read key `ghost` is absent from all composed spaces
        stages: [foreignReadStep, extTail],
      });
      compose({
        name: 'foreign-read-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign read key `ghost` is absent from BaseReq
        stages: [foreignReadStep, baseTail],
      });
      compose({
        name: 'foreign-write-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign write key `ghost` is absent from BaseReq
        stages: [foreignWriteStep, baseTail],
      });
      compose({
        name: 'foreign-consume-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign consumed key `ghost` is absent from BaseReq
        stages: [foreignConsumeStep, baseTail],
      });
      compose({
        name: 'foreign-res-read-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response read key `ghostRes` is absent from BaseRes
        stages: [foreignResReadStep, baseTail],
      });
      compose({
        name: 'foreign-res-write-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response write key `ghostRes` is absent from BaseRes
        stages: [foreignResWriteStep, baseTail],
      });
      compose({
        name: 'foreign-res-consume-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign response consumed key `ghostRes` is absent from BaseRes
        stages: [foreignResConsumeStep, baseTail],
      });
      compose({
        name: 'foreign-short-circuit-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign shortCircuit key `ghostRes` is absent from BaseRes
        stages: [foreignShortCircuitStep, baseTail],
      });
      compose({
        name: 'foreign-req-tail-compose',
        spaces: [baseSpace],
        request: { url: required },
        response: { status: required },
        // @ts-expect-error foreign terminal request key `ghost` is absent from BaseReq
        stages: [foreignReqTail],
      });
      compose({
        name: 'foreign-res-tail-compose',
        spaces: [baseSpace],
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
      compose({
        name: 'disjoint-res-write-collision',
        spaces: [boolStatusSpace],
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

    // Empty pipeline name, invalid/duplicate/empty spaces, and unbound branch rejected structurally at compose.
    expect(() => compose({
      name: '   ',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/non-empty pipeline name/);

    expect(() => compose({
      name: 'empty-spaces',
      spaces: [] as unknown as readonly [typeof space],
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/Pipeline "empty-spaces" spaces must be a non-empty array of Space tokens/);

    const emptyToken = defineSpace();
    expect(() => compose({
      name: 'non-space-entry',
      spaces: [space, {} as unknown as typeof emptyToken],
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/Pipeline "non-space-entry" spaces\[1\] is not a valid Space created by defineSpace/);

    expect(() => compose({
      name: 'duplicate-space',
      spaces: [space, space] as unknown as readonly [typeof space],
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/Pipeline "duplicate-space" passes the same Space more than once in spaces/);

    expect(() => compose({
      name: 'duplicate-empty-space',
      spaces: [space, emptyToken, emptyToken],
      request: {},
      response: { http: required, outcome: required },
      stages: [readRawAgain],
    })).toThrow(/Pipeline "duplicate-empty-space" passes the same Space more than once in spaces/);

    const unbound = defineBranch({
      name: 'unbound-at-runtime',
      to: { go: { response: { needs: { http: required<number>(), outcome: required<string>() } } } },
      execute: async (req, scope) => await scope.to.go(req),
    });
    expect(() => compose({
      name: 'missing-to',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [unbound as unknown as typeof readRawAgain],
    })).toThrow(/must be bound with \.to\(targets\)/);

    // Consumed key needed again throws synchronously at compile, citing pipeline name.
    expect(() => compile(compose({
      name: 'bad-consume-order',
      spaces: [space],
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
    expect(() => compile(compose({
      name: 'unavailable-req-consume',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeUnavailableReq, readRawAgain],
    }))).toThrow(/consumes key "optHint", which is unavailable/);

    const consumeUnavailableRes = defineStep({
      name: 'consume-unavailable-res',
      response: { consumes: ['temp'] },
      execute: async (req, scope) => await scope.next(req),
    });
    expect(() => compile(compose({
      name: 'unavailable-res-consume',
      spaces: [space],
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
    expect(() => compile(compose({
      name: 'optional-res-consume-ok',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalModel, innerShortCircuit, tailWithOptionalModel],
    }))).not.toThrow();
    expect(() => compile(compose({
      name: 'optional-res-double-consume',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [consumeOptionalModel, consumeOptionalModel, tailWithOptionalModel],
    }))).toThrow(/consumed and not re-provided/);

    // Re-provided before later need succeeds.
    expect(() => compile(compose({
      name: 'reprovided',
      spaces: [space],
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
    expect(() => compile(compose({
      name: 'missing-parsed',
      spaces: [space],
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
    expect(() => compile(compose({
      name: 'unified-upstream',
      spaces: [space],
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
    expect(() => compile(compose({
      name: 'missing-temp-arm',
      spaces: [space],
      request: {},
      response: { http: required, outcome: required },
      stages: [outerNeedsTemp, innerMissingTemp, tailWithTemp],
    }))).toThrow(/Pipeline "missing-temp-arm".*requires response key "temp"/);

    // Undeclared response key escaping to pipeline response throws synchronously at compile.
    expect(() => compile(compose({
      name: 'escaping-temp',
      spaces: [space],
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

    const finishPipe = compose({
      name: 'finish',
      spaces: [space],
      request: { hops: required },
      response: { result: required },
      stages: [finish],
    });

    const pipeA: Pipeline<{ hops: number }, { result: string }, unknown> = compose({
      name: 'pipe-a',
      spaces: [space],
      request: { hops: required },
      response: { result: required },
      stages: [bounceA.to({ toB: () => pipeB, done: finishPipe })],
    });

    const pipeB: Pipeline<{ hops: number }, { result: string }, unknown> = compose({
      name: 'pipe-b',
      spaces: [space],
      request: { hops: required },
      response: { result: required },
      stages: [bounceB.to({ toA: () => pipeA })],
    });

    const mutualCompiled = compile(pipeA);
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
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

    const emptyCompiled = compile(compose({
      name: 'dynamic-empty',
      spaces: [space],
      request: { provider: required, hops: required },
      response: { result: required },
      stages: [router.to({})],
    }));
    const populatedCompiled = compile(compose({
      name: 'dynamic-populated',
      spaces: [space],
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

    // Dynamic branch with 0 targets and no shortCircuit fails loudly at compile time.
    const noShortCircuitDynamic = defineBranch({
      name: 'dynamic-no-short-circuit',
      request: { provider: required<string>(), hops: required<number>() },
      to: dynamic({
        request: { consumes: ['provider'] },
        response: { needs: { result: required<string>() } },
      }),
      execute: async (req, scope) => {
        const target = scope.to[req.provider];
        if (target === undefined) throw new Error('missing target');
        const { provider: _p, ...rest } = req;
        return await target(rest);
      },
    });
    expect(() => compile(compose({
      name: 'dynamic-empty-no-short-circuit',
      spaces: [space],
      request: { provider: required, hops: required },
      response: { result: required },
      stages: [noShortCircuitDynamic.to({})],
    }))).toThrow(/Dynamic branch "dynamic-no-short-circuit" in pipeline "dynamic-empty-no-short-circuit" has no targets and no shortCircuit declaration/);

    host.close();
  });

  it('shallow-projects requests at branch boundaries so outer keys remain isolated from target pipelines', async () => {
    const outerSpace = defineSpace<{ x: number; shadow: number }, { observedShadow: string; ok: boolean }>();
    const innerSpace = defineSpace<{ x: number; shadow: string }, { observedShadow: string; ok: boolean }>();

    const leafWithOptionalShadow = compose({
      name: 'leaf-opt-shadow',
      spaces: [innerSpace],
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

    const middleOmitsShadow = compose({
      name: 'middle-omits-shadow',
      spaces: [innerSpace],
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
    const compiled = compile(compose({
      name: 'outer-projected',
      spaces: [outerSpace],
      request: { x: required, shadow: required },
      response: { observedShadow: required, ok: required },
      stages: [outerForward.to({ next: middleOmitsShadow })],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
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
    const targetResSpace = defineSpace<Record<never, never>, { targetResCarrier: TargetCarrier }>();

    // Target space reuses BOTH key names `passCarrier` and `payload` with completely different shapes.
    const targetSpace = defineSpace<
      { passCarrier: TargetCarrier; payload: { plainText: string } },
      { outcome: { text: string }; targetResCarrier: TargetCarrier }
    >();

    // (a) Passing path: target produces `targetResCarrier.targetResource` which crosses back through branch to caller and is disposed by caller's `cancel(subCall)`.
    let disposedPassingTarget = false;
    let disposedPayload = false;
    let reachedPostSubCallCancel = false;

    const targetPassingPipe = compose({
      name: 'target-passing-pipe',
      spaces: [targetSpace],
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
          const targetResource = createScopedResource(scope, {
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

    const passingCompiled = compile(compose({
      name: 'passing-outer',
      spaces: [callerSpace, targetResSpace],
      request: { payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const runnerSpace = defineSpace<Record<never, never>, { text: string }>();
    const runnerCompiled = compile(compose({
      name: 'runner-passing',
      spaces: [runnerSpace],
      request: {},
      response: { text: required },
      stages: [defineTerminal({
        name: 'runner-passing',
        response: { text: required<string>() },
        execute: async (_req, scope) => {
          const payloadResource = createScopedResource(scope, {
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
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); } });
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
    const leakCompiled = compile(compose({
      name: 'leak-outer',
      spaces: [callerSpace, targetResSpace],
      request: { passCarrier: required, payload: required, extra: required },
      response: { outcome: required, targetResCarrier: required },
      stages: [passingBridge.to({ toTarget: targetPassingPipe })],
    }));

    const leakRunnerCompiled = compile(compose({
      name: 'runner-leak',
      spaces: [runnerSpace],
      request: {},
      response: { text: required },
      stages: [defineTerminal({
        name: 'runner-leak',
        response: { text: required<string>() },
        execute: async (_req, scope) => {
          const passResource = createScopedResource(scope, {
            setup: () => ({
              open: () => ({ read: () => 'pass' }),
              dispose: () => { disposedPass = true; },
            }),
          });
          const payloadResource = createScopedResource(scope, {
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
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); } });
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

      const rightReqRequiredShadow = compose({
        name: 'right-req',
        spaces: [rightSpace],
        request: { x: required, shadow: required },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-req-shadow',
          request: { x: required<string>(), shadow: required<string>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightReqOptionalShadow = compose({
        name: 'right-opt',
        spaces: [rightSpace],
        request: { x: required, shadow: optional },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-opt-shadow',
          request: { x: required<string>(), shadow: optional<string>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightReqOnlyRight = compose({
        name: 'right-only-right',
        spaces: [rightSpace],
        request: { x: required, onlyRight: required },
        response: { ok: required },
        stages: [defineTerminal({
          name: 'right-only-right-tail',
          request: { x: required<string>(), onlyRight: required<boolean>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        })],
      });

      const rightResCollidingExtra = compose({
        name: 'right-extra',
        spaces: [rightSpace],
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [defineTerminal({
          name: 'right-res-extra',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), extra: required<number>() },
          execute: async () => ({ ok: true, extra: 42 }),
        })],
      });

      const rightResForeignKey = compose({
        name: 'right-foreign',
        spaces: [rightSpace],
        request: { x: required },
        response: { ok: required, foreign: required },
        stages: [defineTerminal({
          name: 'right-res-foreign',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), foreign: required<boolean>() },
          execute: async () => ({ ok: true, foreign: true }),
        })],
      });

      compose({
        name: 'left-req-collision',
        spaces: [leftSpace],
        request: { x: required, shadow: required },
        response: { ok: required },
        // @ts-expect-error caller `shadow: number` is incompatible with target required `shadow: string`
        stages: [bridge.to({ go: rightReqRequiredShadow })],
      });

      compose({
        name: 'left-opt-collision',
        spaces: [leftSpace],
        request: { x: required, shadow: required },
        response: { ok: required },
        // @ts-expect-error caller `shadow: number` is incompatible with target optional `shadow?: string`
        stages: [bridge.to({ go: rightReqOptionalShadow })],
      });

      compose({
        name: 'left-missing-target-req-key',
        spaces: [leftSpace],
        request: { x: required },
        response: { ok: required },
        // @ts-expect-error target required `onlyRight: boolean` is absent from leftSpace
        stages: [bridge.to({ go: rightReqOnlyRight })],
      });

      compose({
        name: 'left-res-collision',
        spaces: [leftSpace],
        request: { x: required },
        response: { ok: required, extra: required },
        // @ts-expect-error target response `extra: number` is incompatible with caller `extra: string`
        stages: [bridge.to({ go: rightResCollidingExtra })],
      });

      compose({
        name: 'left-foreign-collision',
        spaces: [leftSpace],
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
      const wrongResTarget = compose({
        name: 'wrong-res-target',
        spaces: [defineSpace<{ x: string }, { ok: string }>()],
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
      const numExtraPipe = compose({
        name: 'num-extra',
        spaces: [defineSpace<{ x: string }, { ok: boolean; extra: number }>()],
        request: { x: required },
        response: { ok: required, extra: required },
        stages: [defineTerminal({
          name: 'num-extra-tail',
          request: { x: required<string>() },
          response: { ok: required<boolean>(), extra: required<number>() },
          execute: async () => ({ ok: true, extra: 1 }),
        })],
      });
      const strExtraPipe = compose({
        name: 'str-extra',
        spaces: [defineSpace<{ x: string }, { ok: boolean; extra: string }>()],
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
      compose({
        name: 'multi-edge-disjoint-bad',
        spaces: [boolExtraSpace],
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
      compose({
        name: 'dynamic-union-bad',
        spaces: [leftSpace],
        request: { x: required },
        response: { ok: required, extra: required },
        // @ts-expect-error union target arms carry colliding `extra: number` and foreign `foreign: boolean`
        stages: [dynamicBridge.to(unionTargets)],
      });

      // Union target inputs in ValidTargetForEdge must distribute edge-provides and edge-consumes validation over every union arm.
      const unionPartialShadowTarget = {} as
        | Pipeline<{ x: string; shadow: string }, { ok: boolean }, unknown>
        | Pipeline<{ x: string }, { ok: boolean }, unknown>;
      providesBadShadowBranch.to({
        // @ts-expect-error edge provides `shadow: number`, incompatible with first union arm expecting `shadow: string`
        go: unionPartialShadowTarget,
      });

      const consumesShadowBranch = defineBranch({
        name: 'consumes-shadow',
        request: { x: required<string>(), shadow: required<string>() },
        to: {
          go: {
            request: { consumes: ['shadow'] },
            response: { needs: { ok: required<boolean>() } },
          },
        },
        execute: async (req, scope) => {
          const { shadow: _s, ...rest } = req;
          return await scope.to.go(rest);
        },
      });
      consumesShadowBranch.to({
        // @ts-expect-error edge consumes `shadow` while first union arm requires `shadow: string`
        go: unionPartialShadowTarget,
      });

      const providesStringShadowBranch = defineBranch({
        name: 'provides-string-shadow',
        request: { x: required<string>() },
        to: {
          go: {
            request: { provides: { shadow: required<string>() } },
            response: { needs: { ok: required<boolean>() } },
          },
        },
        execute: async (req, scope) => await scope.to.go({ ...req, shadow: 'ok' }),
      });
      const unionDisjointShadowTarget = {} as
        | Pipeline<{ x: string; shadow: string }, { ok: boolean }, unknown>
        | Pipeline<{ x: string; shadow: boolean }, { ok: boolean }, unknown>;
      providesStringShadowBranch.to({
        // @ts-expect-error edge provides `shadow: string`, incompatible with second union arm expecting `shadow: boolean`
        go: unionDisjointShadowTarget,
      });

      // Positive: edge-provided `shadow: string` fits every arm of both partial and compatible union target inputs.
      providesStringShadowBranch.to({ go: unionPartialShadowTarget });
      const unionCompatibleShadowTarget = {} as
        | Pipeline<{ x: string; shadow: string | number }, { ok: boolean }, unknown>
        | Pipeline<{ x: string; shadow: string | boolean }, { ok: boolean }, unknown>;
      providesStringShadowBranch.to({ go: unionCompatibleShadowTarget });

      const dynamicProvidesNumShadow = defineBranch({
        name: 'dynamic-provides-num-shadow',
        request: { x: required<string>() },
        to: dynamic({
          request: { provides: { shadow: required<number>() } },
          response: { needs: { ok: required<boolean>() } },
        }),
        execute: async (req, scope) => await scope.to.any!({ ...req, shadow: 123 }),
      });
      const dynamicBadUnionInTargets = {} as Readonly<Record<
        string,
        Pipeline<{ x: string; shadow: string } | { x: string }, { ok: boolean }, unknown>
      >>;
      // @ts-expect-error dynamic edge provides `shadow: number`, incompatible with union arm expecting `shadow: string`
      dynamicProvidesNumShadow.to(dynamicBadUnionInTargets);

      const dynamicValidUnionInTargets = {} as Readonly<Record<
        string,
        Pipeline<{ x: string; shadow: number } | { x: string }, { ok: boolean }, unknown>
      >>;
      dynamicProvidesNumShadow.to(dynamicValidUnionInTargets);
    };
    void _crossSpaceSoundness;
  });

  it('supports composed Pipelines as unconditional tails with shallow projection, resource transfer, compile validation, and static soundness', async () => {
    interface OuterSvc { readonly prefix: string }
    const outerSpace = defineSpace<
      { raw: string; stream: boolean; modelId: string; payload: string; opt?: number },
      { httpBody: string; result: string; handle: Resource<string> },
      OuterSvc
    >();

    let seenCoreKeys: string[] = [];
    let disposed = false;

    const core = compose({
      name: 'core-pipe',
      spaces: [outerSpace],
      request: { modelId: required, payload: required, opt: optional },
      response: { result: required, handle: required },
      stages: [defineTerminal({
        name: 'core-terminal',
        services: service<OuterSvc>(),
        request: { modelId: required<string>(), payload: required<string>(), opt: optional<number>() },
        response: { result: required<string>(), handle: required<Resource<string>>() },
        execute: async (req, scope) => {
          seenCoreKeys = Object.keys(req).sort();
          const handle = createScopedResource(scope, {
            setup: () => ({
              open: () => `${scope.services.prefix}:${req.modelId}:${req.payload}`,
              dispose: () => { disposed = true; },
            }),
          });
          return { result: `${req.modelId}/${req.payload}`, handle };
        },
      })],
    });

    const parseStep = defineStep({
      name: 'parse-http',
      request: {
        needs: { raw: required<string>() },
        consumes: ['raw'],
        provides: { stream: required<boolean>(), modelId: required<string>(), payload: required<string>() },
      },
      execute: async (req, scope) => {
        const { raw, ...rest } = req;
        const [modelId, payload] = raw.split(':');
        return await scope.next({ ...rest, stream: true, modelId: modelId!, payload: payload! });
      },
    });

    const encodeStep = defineStep({
      name: 'encode-http',
      request: { needs: { stream: required<boolean>() } },
      response: {
        needs: { result: required<string>(), handle: required<Resource<string>>() },
        consumes: ['result'],
        provides: { httpBody: required<string>() },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { result, ...rest } = res;
        return { ...rest, httpBody: `${req.stream ? 'sse' : 'json'}:${result}` };
      },
    });

    // Chained zero-step wrapper over `core` also resolves cleanly.
    const chainedCore = compose({
      name: 'chained-core',
      spaces: [outerSpace],
      request: { modelId: required, payload: required, opt: optional },
      response: { result: required, handle: required },
      stages: [core],
    });

    const httpEntry = compile(compose({
      name: 'http-entry',
      spaces: [outerSpace],
      request: { raw: required },
      response: { httpBody: required, handle: required },
      stages: [parseStep, encodeStep, chainedCore],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(httpEntry, { raw: 'm1:hi' }, { prefix: 'ok' });
    const out = await call;
    expect(seenCoreKeys).toEqual(['modelId', 'payload']);
    expect(out.httpBody).toBe('sse:m1/hi');
    expect(host.open(out.handle)).toBe('ok:m1:hi');
    host.cancel(call);
    expect(disposed).toBe(true);
    host.close();

    // The same `core` pipeline compiles directly as an independent entry.
    disposed = false;
    const subHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const subCall = subHost.run(compile(core), { modelId: 'm2', payload: 'yo' }, { prefix: 'sub' });
    const subOut = await subCall;
    expect(subHost.open(subOut.handle)).toBe('sub:m2:yo');
    subHost.cancel(subCall);
    expect(disposed).toBe(true);
    subHost.close();

    // Compile-time runtime checks: non-final pipeline rejected by compose(), missing request/response keys rejected by compile().
    expect(() => compose({
      name: 'non-final-pipeline',
      spaces: [outerSpace],
      request: { modelId: required, payload: required },
      response: { result: required, handle: required },
      // @ts-expect-error composed pipelines are only valid in final Tail position
      stages: [core, encodeStep],
    })).toThrow(/Pipeline "core-pipe" in pipeline "non-final-pipeline" must be the final entry in stages/);

    expect(() => compile(compose({
      name: 'missing-tail-req',
      spaces: [outerSpace],
      request: { modelId: required },
      response: { result: required, handle: required },
      stages: [core],
    }))).toThrow(/Pipeline tail "core-pipe" in pipeline "missing-tail-req" requires request key "payload", but it is unavailable/);

    expect(() => compile(compose({
      name: 'undeclared-tail-res',
      spaces: [outerSpace],
      request: { modelId: required, payload: required },
      response: { result: required },
      stages: [core],
    }))).toThrow(/produces undeclared response key "handle"/);

    // Static soundness checks on unconditional Pipeline tails.
    const _pipelineTailStatic = (): void => {
      const foreignOptionalReqPipe = compose({
        name: 'foreign-optional-req',
        spaces: [defineSpace<{ modelId: string; bogus?: string }, { result: string }>()],
        request: { modelId: required, bogus: optional },
        response: { result: required },
        stages: [defineTerminal({
          name: 't',
          request: { modelId: required<string>() },
          response: { result: required<string>() },
          execute: async () => ({ result: 'ok' }),
        })],
      });
      // Matches branch-target semantics: foreign optional request keys are
      // absent at runtime after boundary projection and permitted unless the
      // outer Space declares the same key with an incompatible type.
      compose({
        name: 'allow-foreign-optional-req',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        stages: [foreignOptionalReqPipe],
      });

      const collidingOuterSpace = defineSpace<{ modelId: string; bogus: number }, { result: string }>();
      compose({
        name: 'reject-colliding-optional-req',
        spaces: [collidingOuterSpace],
        request: { modelId: required, bogus: required },
        response: { result: required },
        // @ts-expect-error shared optional request key `bogus` has incompatible type (`number` vs `string`)
        stages: [foreignOptionalReqPipe],
      });

      const foreignRequiredReqPipe = compose({
        name: 'foreign-required-req',
        spaces: [defineSpace<{ modelId: string; bogus: string }, { result: string }>()],
        request: { modelId: required, bogus: required },
        response: { result: required },
        stages: [defineTerminal({
          name: 't',
          request: { modelId: required<string>(), bogus: required<string>() },
          response: { result: required<string>() },
          execute: async () => ({ result: 'ok' }),
        })],
      });
      compose({
        name: 'reject-foreign-required-req',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error foreign required request key `bogus` is not in outerSpace
        stages: [foreignRequiredReqPipe],
      });

      const consumeDowngradeBranch = defineBranch({
        name: 'consume-downgrade-branch',
        request: { modelId: required<string>() },
        to: {
          go: {
            request: {
              consumes: ['modelId'],
              provides: { modelId: optional<string>() },
            },
          },
        },
        execute: async (req, scope) => await scope.to.go(req),
      });
      consumeDowngradeBranch.to({
        // @ts-expect-error consuming `modelId` and only optionally re-providing it cannot satisfy a required `modelId`
        go: foreignOptionalReqPipe,
      });

      const foreignResPipe = compose({
        name: 'foreign-res',
        spaces: [defineSpace<{ modelId: string }, { result: string; bogus: number }>()],
        request: { modelId: required },
        response: { result: required, bogus: required },
        stages: [defineTerminal({
          name: 't',
          request: { modelId: required<string>() },
          response: { result: required<string>(), bogus: required<number>() },
          execute: async () => ({ result: 'ok', bogus: 1 }),
        })],
      });
      compose({
        name: 'reject-foreign-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error foreign response key `bogus` is not in outerSpace
        stages: [foreignResPipe],
      });

      const wrongTypePipe = compose({
        name: 'wrong-type',
        spaces: [defineSpace<{ modelId: number }, { result: string }>()],
        request: { modelId: required },
        response: { result: required },
        stages: [defineTerminal({
          name: 't',
          request: { modelId: required<number>() },
          response: { result: required<string>() },
          execute: async () => ({ result: 'ok' }),
        })],
      });
      compose({
        name: 'reject-wrong-req-type',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error `modelId: number` does not match outerSpace's `modelId: string`
        stages: [wrongTypePipe],
      });

      const extraSvcPipe = compose({
        name: 'extra-svc',
        spaces: [defineSpace<{ modelId: string }, { result: string }, OuterSvc & { extra: boolean }>()],
        request: { modelId: required },
        response: { result: required },
        stages: [defineTerminal({
          name: 't',
          services: service<OuterSvc & { extra: boolean }>(),
          request: { modelId: required<string>() },
          response: { result: required<string>() },
          execute: async () => ({ result: 'ok' }),
        })],
      });
      compose({
        name: 'reject-extra-svc',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error sub-pipeline requires `{ extra: boolean }` service not provided by outerSpace
        stages: [extraSvcPipe],
      });

      // Union response arms on a composed Pipeline tail must all validate keys and types against the enclosing Space.
      const unionForeignResPipe = {} as Pipeline<
        { modelId: string },
        { result: string } | { result: string; bogus: number },
        OuterSvc
      >;
      compose({
        name: 'reject-union-foreign-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error second union response arm introduces foreign key `bogus` absent from outerSpace
        stages: [unionForeignResPipe],
      });

      const unionBranchForeignResPipe = {} as
        | Pipeline<{ modelId: string }, { result: string; httpBody: string }, OuterSvc>
        | Pipeline<{ modelId: string }, { result: string; bogus: number }, OuterSvc>;
      compose({
        name: 'reject-union-branch-foreign-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error second pipeline union arm introduces foreign response key `bogus` absent from outerSpace
        stages: [unionBranchForeignResPipe],
      });

      const unionCollidingExtraResPipe = {} as Pipeline<
        { modelId: string },
        { result: string } | { result: string; httpBody: number },
        OuterSvc
      >;
      compose({
        name: 'reject-union-colliding-extra-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error second union response arm carries `httpBody: number`, incompatible with outerSpace `httpBody: string`
        stages: [unionCollidingExtraResPipe],
      });

      const unionCollidingSharedResPipe = {} as Pipeline<
        { modelId: string },
        { result: string } | { result: number },
        OuterSvc
      >;
      compose({
        name: 'reject-union-colliding-shared-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required },
        // @ts-expect-error second union response arm carries `result: number`, incompatible with outerSpace `result: string`
        stages: [unionCollidingSharedResPipe],
      });

      const validUnionResPipe = {} as
        | Pipeline<{ modelId: string }, { result: string }, OuterSvc>
        | Pipeline<{ modelId: string }, { result: string; httpBody: string }, OuterSvc>;
      compose({
        name: 'allow-valid-union-res',
        spaces: [outerSpace],
        request: { modelId: required },
        response: { result: required, httpBody: optional },
        stages: [validUnionResPipe],
      });
    };
    void _pipelineTailStatic;
  });

  it('short-circuits TypedHandoff when provides and consumes are empty so generic defineStep forwards req and res without casts', async () => {
    const observed: string[] = [];

    const makeGenericObserver = <
      const ReqNeeds extends TypedKeySpec,
      const ResNeeds extends TypedKeySpec,
    >(
      name: string,
      reqNeeds: ReqNeeds,
      resNeeds: ResNeeds,
      onVisit: (tag: string) => void,
    ) => defineStep({
      name,
      request: { needs: reqNeeds },
      response: { needs: resNeeds },
      execute: async (req, scope) => {
        onVisit(`req:${Object.keys(req).sort().join(',')}`);
        const res = await scope.next(req);
        onVisit(`res:${Object.keys(res).sort().join(',')}`);
        return res;
      },
    });

    const space = defineSpace<{ prompt: string; opt?: number }, { reply: string }>();
    const observer = makeGenericObserver(
      'generic-observer',
      { prompt: required<string>(), opt: optional<number>() },
      { reply: required<string>() },
      entry => { observed.push(entry); },
    );

    const compiled = compile(compose({
      name: 'generic-passthrough',
      spaces: [space],
      request: { prompt: required, opt: optional },
      response: { reply: required },
      stages: [
        observer,
        defineTerminal({
          name: 'echo',
          request: { prompt: required<string>() },
          response: { reply: required<string>() },
          execute: async req => ({ reply: `echo:${req.prompt}` }),
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compiled, { prompt: 'hello' }, {});
    expect(await call).toEqual({ reply: 'echo:hello' });
    host.cancel(call);
    host.close();
    expect(observed).toEqual(['req:prompt', 'res:reply']);
  });

  it('enforces directional soundness for services: { needs, provides } across steps, branches, narrowed space keys, and runtime guards', async () => {
    interface BaseSvc {
      readonly mode: string;
      readonly token?: string;
    }
    interface NarrowedSvc {
      readonly mode: 'strict';
      readonly extra: number;
    }

    const baseSpace = defineSpace<{ prompt: string }, { reply: string }, BaseSvc>();
    const strictSpace = defineSpace<{ tag: string }, { ok: boolean }, NarrowedSvc>();
    const serviceFreeSpace = defineSpace<{ prompt: string }, { reply: string }>();

    const wideProvider = defineStep({
      name: 'wide-service-provider',
      services: {
        needs: service<BaseSvc>(),
        provides: service<{ readonly mode: string }>(),
      },
      execute: async (req, scope) => await scope.next(req, { services: { mode: 'loose' } }),
    });

    const foreignProvider = defineStep({
      name: 'foreign-service-provider',
      services: {
        provides: service<{ readonly nonexistent: number }>(),
      },
      execute: async (req, scope) => await scope.next(req, { services: { nonexistent: 1 } }),
    });

    const strictProvider = defineStep({
      name: 'strict-service-provider',
      services: {
        needs: service<BaseSvc>(),
        provides: service<{ readonly mode: 'strict'; readonly token: string }>(),
      },
      execute: async (req, scope) => await scope.next(req, {
        services: { mode: 'strict', token: `${scope.services.token ?? 'none'}:next` },
      }),
    });

    const strictBranch = defineBranch({
      name: 'strict-service-branch',
      services: {
        needs: service<BaseSvc>(),
        provides: service<{ readonly mode: 'strict' }>(),
      },
      to: {
        go: { response: { needs: { reply: required<string>(), ok: required<boolean>() } } },
      },
      execute: async (req, scope) => await scope.to.go(req, { services: { mode: 'strict' } }),
    });

    const strictLeaf = defineTerminal({
      name: 'strict-service-leaf',
      services: service<BaseSvc & NarrowedSvc>(),
      request: { prompt: required<string>(), tag: required<string>() },
      response: { reply: required<string>(), ok: required<boolean>() },
      execute: async (req, scope) => ({
        reply: `${req.prompt}:${req.tag}:${scope.services.mode}:${scope.services.token ?? ''}:${scope.services.extra}`,
        ok: true,
      }),
    });

    const _staticChecks = (): void => {
      defineStep({
        name: 'read-only-service-stage',
        services: service<BaseSvc>(),
        execute: async (req, scope) => {
          // @ts-expect-error stages without services.provides cannot override services
          return await scope.next(req, { services: { mode: 'nope' } });
        },
      });

      defineStep({
        name: 'service-free-stage',
        execute: async (req, scope) => {
          // @ts-expect-error service-free stages cannot pass services overrides
          return await scope.next(req, { services: 123 });
        },
      });

      defineStep({
        name: 'invalid-unknown-provides',
        // @ts-expect-error services.provides rejects unknown
        services: { provides: service<unknown>() },
        execute: async (req, scope) => await scope.next(req),
      });

      compose({
        name: 'rejects-widened-service-write',
        spaces: [baseSpace, strictSpace],
        request: { prompt: required, tag: required },
        response: { reply: required, ok: required },
        // @ts-expect-error wideProvider writes { mode: string }, which violates narrowed NarrowedSvc.mode ('strict')
        stages: [wideProvider, strictLeaf],
      });

      compose({
        name: 'rejects-foreign-service-key',
        spaces: [baseSpace, strictSpace],
        request: { prompt: required, tag: required },
        response: { reply: required, ok: required },
        // @ts-expect-error foreignProvider writes key `nonexistent` absent from composed Services
        stages: [foreignProvider, strictLeaf],
      });

      compose({
        name: 'rejects-service-write-in-service-free-space',
        spaces: [serviceFreeSpace],
        request: { prompt: required },
        response: { reply: required },
        // @ts-expect-error service-free composed space forbids services.provides writes
        stages: [
          foreignProvider,
          defineTerminal({
            name: 'sf-leaf',
            request: { prompt: required<string>() },
            response: { reply: required<string>() },
            execute: async req => ({ reply: req.prompt }),
          }),
        ],
      });
    };
    void _staticChecks;

    // Runtime validation rejects malformed services declarations and undeclared overrides.
    expect(() => defineStep({
      name: 'bad-service-key',
      services: { bogus: service<BaseSvc>() } as never,
      execute: async (req, scope) => await scope.next(req),
    })).toThrow(/Unknown key "bogus"/);

    const branchTarget = compose({
      name: 'strict-branch-target',
      spaces: [baseSpace, strictSpace],
      request: { prompt: required, tag: required },
      response: { reply: required, ok: required },
      stages: [strictLeaf],
    });
    const compiled = compile(compose({
      name: 'valid-service-provides',
      spaces: [baseSpace, strictSpace],
      request: { prompt: required, tag: required },
      response: { reply: required, ok: required },
      stages: [strictProvider, strictBranch.to({ go: branchTarget })],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compiled, { prompt: 'hi', tag: 't1' }, { mode: 'strict', token: 'a', extra: 9 });
    expect(await call).toEqual({ reply: 'hi:t1:strict:a:next:9', ok: true });
    host.cancel(call);
    host.close();

    const undeclaredStage = defineStep({
      name: 'undeclared-runtime-override',
      services: service<BaseSvc>(),
      execute: async (req, scope) => await (
        scope.next as (r: typeof req, o?: unknown) => ReturnType<typeof scope.next>
      )(req, { services: { mode: 'hijack' } }),
    });
    const badCompiled = compile(compose({
      name: 'runtime-rejects-undeclared-override',
      spaces: [baseSpace, strictSpace],
      request: { prompt: required, tag: required },
      response: { reply: required, ok: required },
      stages: [undeclaredStage, strictLeaf],
    }));
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const badCall = host2.run(badCompiled, { prompt: 'hi', tag: 't2' }, { mode: 'strict', extra: 1 });
    await expect(badCall).rejects.toThrow(/cannot override services without declaring services\.provides/);
    host2.cancel(badCall);
    host2.close();
  });
});
