import { hostFor } from './run-fixture.ts';
import {
  asEntry,
  createHostScope,
  defineFacts,
  defineStage,
  optional,
  required,
  transform,
} from '../src/index.ts';
import type {
  Deferred,
  Entry,
  HostScope,
  ManagedStream,
  Pipeline,
  ProducerScope,
  Result,
  RootHostScope,
  StageScope,
  WorkerScope,
} from '../src/index.ts';

export const verifyMandatoryExactSlotsAndOmittedEmptySides = (): void => {
  type Rq = { count: number; label: string; tag: string | number };
  type Rs = { ok: boolean; note: string };
  const space = defineFacts<Rq, Rs>();

  // Omitting empty needs/provides/consumes and empty through sides is valid.
  space.defineStage({
    name: 'omitted-empty-through',
    through: {
      request: { needs: { count: required<number>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  space.defineStage({
    name: 'omitted-request-on-through',
    through: {
      response: { provides: { ok: required<boolean>() } },
    },
    execute: async (facts, scope) => ({ ...(await scope.next(facts)), ok: true }),
  });

  space.defineStage({
    name: 'omitted-both-through-sides',
    through: {},
    execute: async (facts, scope) => await scope.next(facts),
  });

  space.defineStage({
    name: 'omitted-request-on-return',
    return: { provides: { ok: required<boolean>() } },
    execute: async () => ({ ok: true }),
  });

  space.defineStage({
    name: 'missing-type-arg-through',
    through: {
      request: {
        needs: {
          // @ts-expect-error Explicit <T> is mandatory on required<T>().
          count: required(),
          // @ts-expect-error Explicit <T> is mandatory on optional<T>().
          label: optional(),
        },
      },
      response: {
        provides: {
          // @ts-expect-error Explicit <T> is mandatory on response provides.
          ok: required(),
        },
      },
    },
    execute: async (facts, scope) => ({ ...(await scope.next(facts)), ok: true }),
  });

  space.defineStage({
    name: 'non-exact-types-through',
    through: {
      request: {
        needs: {
          // @ts-expect-error Narrower subtype fails ExactEqual.
          label: required<'literal'>(),
          // @ts-expect-error Wider supertype fails ExactEqual.
          count: required<number | string>(),
          // @ts-expect-error Narrower union arm fails ExactEqual.
          tag: required<string>(),
        },
      },
      response: {
        provides: {
          // @ts-expect-error any fails ExactEqual.
          ok: required<any>(),
          // @ts-expect-error never fails ExactEqual.
          note: optional<never>(),
        },
      },
    },
    execute: async (facts, scope) => ({ ...(await scope.next(facts)), ok: true }),
  });

  space.defineStage({
    name: 'missing-type-arg-return',
    // @ts-expect-error Return-only stage rejects omitted <T> on required() and optional().
    request: { needs: { count: required(), label: optional() } },
    return: {
      provides: {
        // @ts-expect-error Return-only stage rejects omitted <T> in return.provides.
        ok: required(),
      },
    },
    execute: async () => ({ ok: true }),
  });

  space.defineStage({
    name: 'unknown-and-overlapping-keys',
    through: {
      request: {
        needs: {
          count: required<number>(),
          // @ts-expect-error Undeclared request key.
          missing: required<string>(),
        },
        provides: { label: required<string>() },
        // @ts-expect-error Consuming a key that is also provided is invalid.
        consumes: ['label'],
      },
    },
    execute: async (facts, scope) => await scope.next(facts as never),
  });

  space.defineStage({
    name: 'forbid-returning-consumed-key',
    through: {
      request: { needs: { label: required<string>() }, consumes: ['label'] },
    },
    execute: async (facts, scope) => {
      // @ts-expect-error Consumed request key cannot be forwarded to next.
      return await scope.next(facts);
    },
  });

  space.defineStage({
    name: 'forbid-into-request-needs-named',
    // @ts-expect-error into[k].request.needs is forbidden; declare request inputs on top-level request.needs.
    into: {
      peer: {
        request: {
          needs: { count: required<number>() },
        },
      },
    },
    execute: async (_facts, _scope) => ({}) as never,
  });

  space.defineStage({
    name: 'forbid-into-request-needs-homogeneous',
    // @ts-expect-error Homogeneous into.request.needs is forbidden.
    into: {
      request: {
        needs: { count: required<number>() },
      },
    },
    execute: async (_facts, _scope) => ({}) as never,
  });

  // Positive check: named and homogeneous into edges with only provides/consumes compile cleanly.
  space.defineStage({
    name: 'valid-into-named',
    request: { needs: { count: required<number>(), label: required<string>() } },
    into: {
      peer: {
        request: { consumes: ['label'] },
        response: { needs: { ok: required<boolean>() } },
      },
    },
    execute: async (facts, scope) => {
      const { label: _, ...rest } = facts;
      return await scope.into.peer(rest);
    },
  });

  space.defineStage({
    name: 'valid-into-homogeneous',
    request: { needs: { count: required<number>() } },
    into: {
      response: { needs: { ok: required<boolean>() } },
    },
    execute: async (facts, scope) => await scope.into.peer!(facts),
  });

  // return.provides is enforced statically even when through.response is empty.
  space.defineStage({
    name: 'return-enforced-with-empty-through-response',
    through: {
      request: { needs: { count: required<number>() } },
    },
    return: {
      provides: { ok: required<boolean>() },
    },
    execute: async (facts, scope) => {
      if (facts.count === 0) return { ok: false };
      return await scope.next(facts);
    },
  });

  space.defineStage({
    name: 'return-missing-key-rejected-with-empty-through-response',
    through: {
      request: { needs: { count: required<number>() } },
    },
    return: {
      provides: { ok: required<boolean>() },
    },
    // @ts-expect-error Empty object does not satisfy return.provides or ContinuationResult.
    execute: async () => ({}),
  });

  space.defineStage({
    name: 'return-wrong-type-rejected-with-empty-through-response',
    through: {
      request: { needs: { count: required<number>() } },
    },
    return: {
      provides: { ok: required<boolean>() },
    },
    // @ts-expect-error Wrong property type does not satisfy return.provides.
    execute: async () => ({ ok: 'nope' }),
  });

  space.defineStage({
    name: 'through-only-empty-response-rejects-plain-empty-return',
    through: {
      request: { needs: { count: required<number>() } },
    },
    // @ts-expect-error Forwarding-only stage cannot return an unrelated empty object.
    execute: async () => ({}),
  });

  const terminal = space.defineStage({
    name: 'valid-terminal',
    request: { needs: { count: required<number>() } },
    return: { provides: { ok: required<boolean>() } },
    execute: async () => ({ ok: true }),
  });

  space.compose('bad-compose-slots', {
    entry: {
      // @ts-expect-error Explicit <T> is mandatory on compose entry.
      count: required(),
    },
    exit: {
      // @ts-expect-error Type must match Rs['ok'] exactly.
      ok: required<unknown>(),
    },
    stages: [],
    ending: terminal,
  });
};

export const verifyCompositeHandleDeclarations = (): void => {
  interface HttpResp {
    readonly status: number;
    readonly body: Uint8Array | ManagedStream<Uint8Array, string> | null;
  }
  type Outcome =
    | { readonly kind: 'stream'; readonly stream: ManagedStream<string, string> }
    | { readonly kind: 'result'; readonly value: string }
    | { readonly kind: 'error'; readonly message: string };
  type HttpResult = Result<HttpResp, { readonly code: string }>;
  interface Pair {
    readonly left?: Deferred<number>;
    readonly right: ManagedStream<number, never>;
  }

  type Rq = {
    body: { readonly stream: ManagedStream<Uint8Array, never> } | null;
    plain: { readonly count: number };
    topStream: ManagedStream<string, never>;
    openRecord: Record<string, unknown>;
    unsafeAny: any;
  };
  type Rs = {
    http: HttpResp | null;
    outcome: Outcome;
    httpResult: HttpResult;
    pair: Pair;
    plain: { readonly status: number };
  };

  // Valid depth-1, multi-segment, union, optional, and multi-path handle declarations.
  const base = defineFacts<Rq, Rs>({
    handles: {
      request: {
        body: [['stream']],
      },
      response: {
        http: [['body']],
        outcome: [['stream']],
        httpResult: [['value', 'body']],
        pair: [['left'], ['right']],
      },
    },
  });

  // Extended space inherits parent handles and checks new handles against combined space.
  base.extend<object, { extra: { readonly nested: { readonly def: Deferred<boolean> } } }>({
    handles: {
      response: {
        extra: [['nested', 'def']],
        http: [['body']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      response: {
        // @ts-expect-error Non-handle leaf segment is rejected.
        http: [['status']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      response: {
        // @ts-expect-error Intermediate object leaf that cannot carry a handle is rejected.
        httpResult: [['value']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      response: {
        // @ts-expect-error Non-handle leaf in multi-segment path is rejected.
        httpResult: [['value', 'status']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      response: {
        // @ts-expect-error Unknown fact key is rejected.
        bogus: [['body']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      response: {
        // @ts-expect-error Empty handle path list is rejected.
        http: [],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      request: {
        // @ts-expect-error Top-level handle keys do not admit nested paths.
        topStream: [['anything']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      request: {
        // @ts-expect-error Index-signature objects do not admit undeclared handle paths.
        openRecord: [['stream']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      request: {
        // @ts-expect-error Non-handle plain object key is rejected.
        plain: [['count']],
      },
    },
  });

  defineFacts<Rq, Rs>({
    handles: {
      request: {
        // @ts-expect-error any does not admit arbitrary handle paths.
        unsafeAny: [['stream']],
      },
    },
  });
};

export const verifySpaceFreeStagesExtendAndGenericOpFactories = (): void => {
  interface BaseServices { readonly base: () => string }
  interface ChildServices extends BaseServices { readonly extra: () => number }
  interface SiblingServices extends BaseServices { readonly sibling: () => boolean }

  type BaseRq = { shared: string };
  type BaseRs = { result: number };

  const base = defineFacts<BaseRq, BaseRs, BaseServices>();
  const child = base.extend<{ childOnly: boolean }, { childOut: string }, ChildServices>();
  const sibling = base.extend<{ siblingOnly: number }, { siblingOut: boolean }, SiblingServices>();

  // Space-free stage (direct call without services, and curried call with services).
  const freeNoService = defineStage({
    name: 'free-no-service',
    through: {
      request: { needs: { shared: required<string>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const freeWithBaseService = defineStage<BaseServices>()({
    name: 'free-base-service',
    through: {
      request: { needs: { shared: required<string>() } },
      response: { needs: { result: required<number>() } },
    },
    execute: async (facts, scope) => {
      scope.services.base();
      return await scope.next(facts);
    },
  });

  // Space-free stage rejects missing <T>.
  defineStage({
    name: 'free-missing-t',
    through: {
      request: {
        needs: {
          // @ts-expect-error Space-free defineStage still mandates explicit <T>.
          shared: required(),
        },
      },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  // Space-free stage rejects overlapping provides and consumes at compile time.
  defineStage({
    name: 'free-overlap-through',
    through: {
      request: {
        provides: { shared: required<string>() },
        // @ts-expect-error Space-free through stage rejects consuming a key it also provides.
        consumes: ['shared'],
      },
    },
    execute: async (facts, scope) => await scope.next(facts as never),
  });

  defineStage({
    name: 'free-overlap-into-request',
    // @ts-expect-error Space-free into request side rejects consuming a key it also provides.
    into: {
      peer: {
        request: {
          provides: { shared: required<string>() },
          consumes: ['shared'],
        },
      },
    },
    execute: async (_facts, _scope) => ({}) as never,
  });

  defineStage({
    name: 'free-overlap-into-response',
    // @ts-expect-error Space-free into response side rejects consuming a key it also provides.
    into: {
      peer: {
        response: {
          provides: { result: required<number>() },
          consumes: ['result'],
        },
      },
    },
    execute: async (_facts, _scope) => ({}) as never,
  });

  // Positive witness: space-free into with disjoint provides and consumes compiles cleanly.
  defineStage({
    name: 'free-disjoint-into',
    into: {
      peer: {
        request: {
          provides: { shared: required<string>() },
          consumes: ['otherReq'],
        },
        response: {
          provides: { result: required<number>() },
          consumes: ['otherRes'],
        },
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.into.peer({ ...facts, shared: 'ok' });
      return { ...back, result: 1 };
    },
  });

  const freeWrongType = defineStage({
    name: 'free-wrong-type',
    through: {
      request: { needs: { shared: required<number>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const freeForeignKey = defineStage({
    name: 'free-foreign-key',
    through: {
      request: { consumes: ['notInSpace'] },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const parentStage = base.defineStage({
    name: 'parent-stage',
    through: {
      request: { needs: { shared: required<string>() } },
      response: { needs: { result: required<number>() } },
    },
    execute: async (facts, scope) => {
      scope.services.base();
      return await scope.next(facts);
    },
  });

  const siblingStage = sibling.defineStage({
    name: 'sibling-stage',
    through: {
      request: { needs: { siblingOnly: required<number>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const childTerminal = child.defineStage({
    name: 'child-terminal',
    request: { needs: { shared: required<string>(), childOnly: required<boolean>() } },
    return: { provides: { result: required<number>(), childOut: required<string>() } },
    execute: async (facts, scope) => ({
      result: scope.services.extra(),
      childOut: `${facts.shared}:${facts.childOnly}`,
    }),
  });

  // Parent-space and space-free stages compose cleanly into extended child space.
  child.compose('valid-extended', {
    entry: { shared: required<string>(), childOnly: required<boolean>() },
    exit: { result: required<number>(), childOut: required<string>() },
    stages: [freeNoService, freeWithBaseService, parentStage],
    ending: childTerminal,
  });

  child.compose('reject-sibling', {
    entry: { shared: required<string>(), childOnly: required<boolean>() },
    exit: { result: required<number>(), childOut: required<string>() },
    // @ts-expect-error Sibling stage uses keys and services outside child space.
    stages: [siblingStage],
    ending: childTerminal,
  });

  child.compose('reject-free-wrong-type', {
    entry: { shared: required<string>(), childOnly: required<boolean>() },
    exit: { result: required<number>(), childOut: required<string>() },
    // @ts-expect-error Space-free stage value type disagrees with child space.
    stages: [freeWrongType],
    ending: childTerminal,
  });

  child.compose('reject-free-foreign-consumes', {
    entry: { shared: required<string>(), childOnly: required<boolean>() },
    exit: { result: required<number>(), childOut: required<string>() },
    // @ts-expect-error Space-free stage consumes a key outside child space.
    stages: [freeForeignKey],
    ending: childTerminal,
  });

  // Generic <Op> stage factory over parameterized operation fact spaces.
  interface OpTable {
    readonly chat: { readonly req: { readonly prompt: string }; readonly res: { readonly text: string } };
    readonly embed: { readonly req: { readonly input: string }; readonly res: { readonly vec: number[] } };
  }
  type OpName = keyof OpTable;
  type OpOutcome<Op extends OpName> =
    | { readonly kind: 'stream'; readonly stream: ManagedStream<OpTable[Op]['res'], string> }
    | { readonly kind: 'result'; readonly value: OpTable[Op]['res'] };

  const opBase = defineFacts<{ readonly model: string }, { readonly status: number }>();
  const opSpace = <Op extends OpName>() => opBase.extend<
    { readonly payload: OpTable[Op]['req'] },
    { readonly outcome: OpOutcome<Op> }
  >({
    handles: {
      response: {
        outcome: [['stream']],
      },
    },
  });

  const makeAuditStage = <Op extends OpName>() => opSpace<Op>().defineStage({
    name: 'audit',
    through: {
      request: { needs: { model: required<string>(), payload: required<OpTable[Op]['req']>() } },
      response: { needs: { outcome: required<OpOutcome<Op>>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const chatSpace = opSpace<'chat'>();
  chatSpace.compose('chat-op', {
    entry: { model: required<string>(), payload: required<OpTable['chat']['req']>() },
    exit: { status: required<number>(), outcome: required<OpOutcome<'chat'>>() },
    stages: [makeAuditStage<'chat'>()],
    ending: chatSpace.defineStage({
      name: 'chat-end',
      request: { needs: { payload: required<OpTable['chat']['req']>() } },
      return: { provides: { status: required<number>(), outcome: required<OpOutcome<'chat'>>() } },
      execute: async ({ payload }) => ({ status: 200, outcome: { kind: 'result', value: { text: payload.prompt } } }),
    }),
  });
};

export const verifyIntoContractsEntrySoundnessAndLeakRejection = (): void => {
  interface BaseSvc { readonly base: number }
  interface SubSvc extends BaseSvc { readonly sub: string }

  type Rq = { a: string; b: number };
  type Rs = { ok: boolean; opt: string; consumed: number };
  const space = defineFacts<Rq, Rs, SubSvc>();

  // Covariant closed key sets (out IK, out OK) and contravariant services (in S).
  type PluginContract = Pipeline<
    { readonly a: string; readonly b: number },
    { readonly ok: boolean; readonly opt?: string },
    SubSvc
  >;

  const validMinimalPlugin: PluginContract = defineFacts<{ a: string }, { ok: boolean }, BaseSvc>().compose('minimal', {
    entry: { a: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: defineFacts<{ a: string }, { ok: boolean }, BaseSvc>().defineStage({
      name: 'minimal-end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const validNarrowedOptPlugin: PluginContract = defineFacts<Rq, { ok: boolean; opt: string }, SubSvc>().compose('narrowed', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>(), opt: required<string>() },
    stages: [],
    ending: defineFacts<Rq, { ok: boolean; opt: string }, SubSvc>().defineStage({
      name: 'narrowed-end',
      request: { needs: { a: required<string>(), b: required<number>() } },
      return: { provides: { ok: required<boolean>(), opt: required<string>() } },
      execute: async () => ({ ok: true, opt: 'used' }),
    }),
  });

  const leakingPlugin = defineFacts<Rq, { ok: boolean; leaked: number }, SubSvc>().compose('leaking', {
    entry: { a: required<string>() },
    exit: { ok: required<boolean>(), leaked: required<number>() },
    stages: [],
    ending: defineFacts<Rq, { ok: boolean; leaked: number }, SubSvc>().defineStage({
      name: 'leaking-end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<boolean>(), leaked: required<number>() } },
      execute: async () => ({ ok: true, leaked: 1 }),
    }),
  });

  // @ts-expect-error Leaked output key breaks covariant closed OK.
  const _badLeakAssign: PluginContract = leakingPlugin;

  const extraInputPlugin = defineFacts<Rq & { extra: boolean }, { ok: boolean }, SubSvc>().compose('extra-in', {
    entry: { a: required<string>(), extra: optional<boolean>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: defineFacts<Rq & { extra: boolean }, { ok: boolean }, SubSvc>().defineStage({
      name: 'extra-in-end',
      request: { needs: { a: required<string>(), extra: optional<boolean>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  // @ts-expect-error Undeclared input key (even optional) breaks covariant closed IK.
  const _badInputAssign: PluginContract = extraInputPlugin;

  const router = space.defineStage({
    name: 'router',
    request: { needs: { a: required<string>(), b: required<number>() } },
    into: {
      response: { needs: { ok: required<boolean>(), opt: optional<string>() } },
    },
    execute: async (facts, scope) => await scope.into.one!(facts),
  });

  // Valid homogeneous plugin mount.
  const mounted = space.compose('mounted', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>(), opt: optional<string>() },
    stages: [],
    ending: router,
    targets: { one: validMinimalPlugin, two: validNarrowedOptPlugin },
  });

  // Rejects undeclared leaked target exit keys at compose() (key outside Rs).
  space.compose('reject-leaked-outside-rs', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: router,
    targets: {
      // @ts-expect-error Leaked target exit key `leaked` is rejected at compose().
      bad: leakingPlugin,
    },
  });

  // Rejects undeclared leaked target exit key that IS in Rs but NOT in caller exit or consumed by stages!
  const inRsButUndeclaredExit = space.compose('in-rs-extra', {
    entry: { a: required<string>() },
    exit: { ok: required<boolean>(), opt: required<string>() },
    stages: [],
    ending: space.defineStage({
      name: 'in-rs-extra-end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<boolean>(), opt: required<string>() } },
      execute: async () => ({ ok: true, opt: 'leaked-into-exit' }),
    }),
  });

  space.compose('reject-leaked-in-rs-not-in-exit', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: router,
    targets: {
      // @ts-expect-error Target exit key `opt` is not in caller exit and not consumed by any stage.
      bad: inRsButUndeclaredExit,
    },
  });

  // Consuming the target exit key in an upper stage allows composition cleanly.
  const consumesOpt = space.defineStage({
    name: 'consumes-opt',
    through: {
      response: { needs: { opt: optional<string>() }, consumes: ['opt'] },
    },
    execute: async (facts, scope) => {
      const { opt: _, ...rest } = await scope.next(facts);
      return rest;
    },
  });

  space.compose('allow-consumed-target-exit-key', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [consumesOpt],
    ending: router,
    targets: { good: inRsButUndeclaredExit },
  });

  // Directional value-type checks across into boundaries (in I, out O).
  const mismatchReqTarget = defineFacts<{ a: number }, { ok: boolean }, SubSvc>().compose('bad-req', {
    entry: { a: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: defineFacts<{ a: number }, { ok: boolean }, SubSvc>().defineStage({
      name: 'bad-req-end',
      request: { needs: { a: required<number>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  });

  const mismatchResTarget = defineFacts<{ a: string }, { ok: string }, SubSvc>().compose('bad-res', {
    entry: { a: required<string>() },
    exit: { ok: required<string>() },
    stages: [],
    ending: defineFacts<{ a: string }, { ok: string }, SubSvc>().defineStage({
      name: 'bad-res-end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<string>() } },
      execute: async () => ({ ok: 'not-bool' }),
    }),
  });

  space.compose('reject-into-req-mismatch', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: router,
    targets: {
      // @ts-expect-error Supplied request value string does not satisfy target entry number.
      bad: mismatchReqTarget,
    },
  });

  space.compose('reject-into-res-mismatch', {
    entry: { a: required<string>(), b: required<number>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: router,
    targets: {
      // @ts-expect-error Target response string does not satisfy caller response need boolean.
      bad: mismatchResTarget,
    },
  });

  // Entry<I, O, S> prevents widening input key sets so undeclared keys cannot bypass checkEntry.
  const checkedEntry = asEntry(mounted);
  // @ts-expect-error Entry cannot be widened with an extra required input key.
  const _widenedReq: Entry<{ readonly a: string; readonly b: number; readonly extra: string }, { readonly ok: boolean; readonly opt?: string }, SubSvc> = checkedEntry;
  // @ts-expect-error Entry cannot be widened with an extra optional input key.
  const _widenedOpt: Entry<{ readonly a: string; readonly b: number; readonly extra?: string }, { readonly ok: boolean; readonly opt?: string }, SubSvc> = checkedEntry;
  // Entry still assigns to Pipeline and preserves contravariant S and covariant O.
  const _asPipeline: Pipeline<{ readonly a: string; readonly b: number }, { readonly ok: boolean; readonly opt?: string }, SubSvc> = checkedEntry;
  const baseServiceEntry = asEntry(defineFacts<{ a: string }, { ok: boolean }, BaseSvc>().compose('base-svc-entry', {
    entry: { a: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: defineFacts<{ a: string }, { ok: boolean }, BaseSvc>().defineStage({
      name: 'base-svc-end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  }));
  const _entrySubServiceAndCovariantOut: Entry<{ readonly a: string }, { readonly ok: boolean; readonly opt?: string }, SubSvc> = baseServiceEntry;
  void _badLeakAssign;
  void _badInputAssign;
  void _widenedReq;
  void _widenedOpt;
  void _asPipeline;
  void _entrySubServiceAndCovariantOut;
};

export const verifyScopeHierarchyPolymorphicThisAndTransform = (): void => {
  interface Svc { readonly tag: string }
  const space = defineFacts<{ value: number }, { value: number; stream: ManagedStream<number, never> }, Svc>();

  // StageScope never combines next and into (no FullStageScope).
  type Impossible = StageScope<Svc, () => Promise<object>, { readonly a: () => Promise<object> }>;
  const assertNever = (_value: Impossible): void => {};
  // @ts-expect-error StageScope with both Next and Into collapses to never.
  assertNever({});

  // Polymorphic this on ProducerScope preserves next and into on producer scopes.
  space.defineStage({
    name: 'poly-through',
    through: {
      request: { needs: { value: required<number>() } },
      response: { needs: { value: required<number>() }, provides: { stream: required<ManagedStream<number, never>>() } },
    },
    execute: async (facts, scope) => {
      const stream = scope.createStream<number>(async function* (producer) {
        const back = await producer.next(facts);
        yield { ok: true, value: back.value };
        producer.discard(Promise.resolve());
      });
      const back = await scope.next(facts);
      return { ...back, stream };
    },
  });

  space.defineStage({
    name: 'poly-into',
    request: { needs: { value: required<number>() } },
    into: {
      child: {
        response: { needs: { value: required<number>() }, provides: { stream: required<ManagedStream<number, never>>() } },
      },
    },
    execute: async (facts, scope) => {
      const stream = scope.createStream<number>(async function* (producer) {
        const back = await producer.into.child(facts);
        yield { ok: true, value: back.value };
      });
      const back = await scope.into.child(facts);
      return { ...back, stream };
    },
  });

  // Transform helper preserves invocation-local closure and optional omitted sides.
  space.defineStage({
    name: 'transform-stage',
    through: {
      request: { needs: { value: required<number>() } },
      response: { needs: { value: required<number>() } },
    },
    execute: transform(scope => {
      const _tag: string = scope.services.tag;
      return {
        request: facts => ({ ...facts, value: facts.value + 1 }),
        response: back => ({ ...back, value: back.value + _tag.length }),
      };
    }),
  });

  // Scope hierarchy property boundaries.
  const checkWorker = (worker: WorkerScope<Svc>): void => {
    void worker.log;
    void worker.services.tag;
    // @ts-expect-error WorkerScope does not carry signal.
    void worker.signal;
    // @ts-expect-error WorkerScope does not carry detach.
    void worker.detach;
  };
  const checkHost = (host: HostScope): void => {
    void host.signal;
    void host.read;
    void host.discard;
    void host.abort;
    void host.run;
    // @ts-expect-error HostScope does not expose close() (RootHostScope does).
    host.close();
  };
  const checkRootHost = (root: RootHostScope): void => {
    root.close();
  };
  const checkProducer = (producer: ProducerScope<Svc>): void => {
    void producer.detach;
    void producer.createStream;
    void producer.wrapStream;
    void producer.createDeferred;
    void producer.wrapDeferred;
    // @ts-expect-error ProducerScope does not expose next.
    void producer.next;
    // @ts-expect-error ProducerScope does not expose into.
    void producer.into;
  };
  const _root: RootHostScope = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const _fixture = hostFor<Svc>({ tag: 'x' });
  void checkWorker;
  void checkHost;
  void checkRootHost;
  void checkProducer;
  void _root;
  void _fixture;
};

export const verifyCrossSpaceIntoTargetAndSpaceFreeInto = (): void => {
  type AlphaRq = { payload: { prompt: string }; shared: string; alphaOnly: number };
  type AlphaRs = { outcome: { text: string }; sharedOut: boolean };
  type BetaRq = { payload: { messages: string[] }; shared: string };
  type BetaRs = { outcome: { blocks: string[] }; sharedOut: boolean; betaTemp: number };

  const alpha = defineFacts<AlphaRq, AlphaRs>();
  const beta = defineFacts<BetaRq, BetaRs>();

  const betaPipeline = beta.compose('beta-body', {
    entry: { payload: required<{ messages: string[] }>(), shared: required<string>() },
    exit: { outcome: required<{ blocks: string[] }>(), sharedOut: required<boolean>(), betaTemp: required<number>() },
    stages: [],
    ending: beta.defineStage({
      name: 'beta-end',
      request: { needs: { payload: required<{ messages: string[] }>(), shared: required<string>() } },
      return: {
        provides: {
          outcome: required<{ blocks: string[] }>(),
          sharedOut: required<boolean>(),
          betaTemp: required<number>(),
        },
      },
      execute: async ({ payload }) => ({ outcome: { blocks: payload.messages }, sharedOut: true, betaTemp: 1 }),
    }),
  });

  // Valid cross-space translation using target: beta (without redundant into.beta.request.needs).
  const translateToBeta = alpha.defineStage({
    name: 'translate-alpha-to-beta',
    request: { needs: { payload: required<{ prompt: string }>(), shared: required<string>(), alphaOnly: required<number>() } },
    into: {
      beta: {
        target: beta,
        request: {
          provides: { payload: required<{ messages: string[] }>() },
          consumes: ['alphaOnly'],
        },
        response: {
          needs: { outcome: required<{ blocks: string[] }>(), betaTemp: required<number>() },
          provides: { outcome: required<{ text: string }>() },
          consumes: ['betaTemp'],
        },
      },
    },
    execute: async (facts, scope) => {
      const { alphaOnly: _, ...rest } = facts;
      const back = await scope.into.beta({ ...rest, payload: { messages: [facts.payload.prompt] } });
      const { betaTemp: __, ...resRest } = back;
      return { ...resRest, outcome: { text: back.outcome.blocks.join('\n') } };
    },
  });

  alpha.compose('alpha-to-beta-valid', {
    entry: { payload: required<{ prompt: string }>(), shared: required<string>(), alphaOnly: required<number>() },
    exit: { outcome: required<{ text: string }>(), sharedOut: required<boolean>() },
    stages: [],
    ending: translateToBeta,
    targets: { beta: betaPipeline },
  });

  // Forgetting to consume betaTemp leaks a target exit key outside AlphaRs at compose().
  const leakyTranslate = alpha.defineStage({
    name: 'leaky-translate',
    request: { needs: { payload: required<{ prompt: string }>(), shared: required<string>() } },
    into: {
      beta: {
        target: beta,
        request: { provides: { payload: required<{ messages: string[] }>() } },
        response: {
          needs: { outcome: required<{ blocks: string[] }>() },
          provides: { outcome: required<{ text: string }>() },
        },
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.into.beta({ ...facts, payload: { messages: [facts.payload.prompt] } });
      return { ...back, outcome: { text: back.outcome.blocks.join('\n') } };
    },
  });

  alpha.compose('alpha-to-beta-leaks-betaTemp', {
    entry: { payload: required<{ prompt: string }>(), shared: required<string>() },
    exit: { outcome: required<{ text: string }>(), sharedOut: required<boolean>() },
    stages: [],
    ending: leakyTranslate,
    targets: {
      // @ts-expect-error Unconsumed target exit key betaTemp leaks out of target pipeline.
      beta: betaPipeline,
    },
  });

  // Space-free into stage validates non-target keys against owning space at compose().
  const spaceFreeInto = defineStage({
    name: 'space-free-into',
    request: { needs: { shared: required<string>() } },
    into: {
      peer: {
        response: { needs: { sharedOut: required<boolean>() } },
      },
    },
    execute: async (facts, scope) => await scope.into.peer(facts),
  });

  const spaceFreeIntoBadKey = defineStage({
    name: 'space-free-into-bad-key',
    request: { needs: { shared: required<string>() } },
    into: {
      peer: {
        response: { needs: { sharedOut: required<string>() } },
      },
    },
    execute: async (facts, scope) => await scope.into.peer(facts),
  });

  const alphaLeaf = alpha.compose('alpha-leaf', {
    entry: { shared: required<string>() },
    exit: { sharedOut: required<boolean>() },
    stages: [],
    ending: alpha.defineStage({
      name: 'alpha-leaf-end',
      request: { needs: { shared: required<string>() } },
      return: { provides: { sharedOut: required<boolean>() } },
      execute: async () => ({ sharedOut: true }),
    }),
  });

  alpha.compose('space-free-into-valid', {
    entry: { shared: required<string>() },
    exit: { sharedOut: required<boolean>() },
    stages: [],
    ending: spaceFreeInto,
    targets: { peer: alphaLeaf },
  });

  alpha.compose('space-free-into-wrong-type', {
    entry: { shared: required<string>() },
    exit: { sharedOut: required<boolean>() },
    stages: [],
    // @ts-expect-error Space-free into edge response.needs type string disagrees with AlphaRs['sharedOut'] boolean.
    ending: spaceFreeIntoBadKey,
    // @ts-expect-error Target pipeline sharedOut boolean also disagrees with spaceFreeIntoBadKey's string need.
    targets: { peer: alphaLeaf },
  });
};
