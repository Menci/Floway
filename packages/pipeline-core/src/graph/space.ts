import {
  EMPTY_EXTRACTORS,
  getInternal,
  normalizeExtractors,
  normalizeIntoEdge,
  normalizeOutgoingRequest,
  normalizeResponseEdge,
  normalizeSpec,
  pipelineInternals,
  spaceInternals,
  stageInternals,
} from './ir.ts';
import type {
  NormalizedIntoEdge,
  PipelineInternal,
  RawTargetRef,
  SpaceInternal,
  StageInternal,
  StageInternalKind,
} from './ir.ts';
import type { StageScope } from '../scope.ts';
import { DYNAMIC_INTO_BRAND } from '../spec.ts';
import type {
  ConsumesKey,
  DynamicIntoMarker,
  DynamicTailTarget,
  EmptyRecord,
  ExactKeySpec,
  Handoff,
  IntoEdgeTargetMeta,
  KeySpec,
  MergeSpace,
  NamedTailTargets,
  OptionalSpecKeys,
  PickSpec,
  Pipeline,
  PipelineTarget,
  RequiredSpecKeys,
  Simplify,
  Stage,
  StreamExtractors,
  Tail,
} from '../spec.ts';

declare const SPACE_BRAND: unique symbol;
declare const SAME_SPACE_TARGET_BRAND: unique symbol;

type KnownKeys<T> = { [K in keyof T]: string extends K ? never : number extends K ? never : K }[keyof T];
type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;
type SameSpaceTarget = { readonly [SAME_SPACE_TARGET_BRAND]: true };

type AnySpaceBrand = {
  readonly [SPACE_BRAND]: { readonly request: unknown; readonly response: unknown; readonly services: unknown };
};

type ResolveSpace<T, Default> = T extends SameSpaceTarget ? Default : T;
type EdgeTarget<Edge, Dir extends 'request' | 'response', Fallback> =
  Edge extends { readonly space: { readonly [SPACE_BRAND]: Record<Dir, infer T> } } ? T : Fallback;
type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;
type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];
type AsKeySpec<T, Spec> = Spec extends KeySpec<T> ? Spec : EmptyRecord;
type IsSameSpaceEdge<Edge> = Edge extends { readonly space: AnySpaceBrand } ? false : true;

type ValidatedIntoEdge<CallerReq, CallerRes, Edge> = {
  readonly space?: AnySpaceBrand;
  readonly request?: {
    readonly needs?: never;
    readonly provides?: ExactKeySpec<EdgeTarget<Edge, 'request', CallerReq>, EdgeSpec<Edge, 'request', 'provides'>>;
    readonly consumes?: ConsumesKey<CallerReq>;
  };
  readonly response?: {
    readonly needs?: ExactKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>;
    readonly provides?: ExactKeySpec<CallerRes, EdgeSpec<Edge, 'response', 'provides'>>;
    readonly consumes?: ConsumesKey<EdgeTarget<Edge, 'response', CallerRes>>;
  };
};

type ValidatedIntoEdges<CallerReq, CallerRes, Edges> = {
  readonly [K in keyof Edges]: ValidatedIntoEdge<CallerReq, CallerRes, Edges[K]>;
};

type EdgeCallFn<CallerReq, CallerRes, ReqNeeds extends KeySpec<CallerReq>, Edge> = (
  req: Handoff<
    CallerReq,
    ReqNeeds,
    EdgeTarget<Edge, 'request', CallerReq>,
    AsKeySpec<EdgeTarget<Edge, 'request', CallerReq>, EdgeSpec<Edge, 'request', 'provides'>>,
    EdgeConsumes<Edge, 'request'>
  >,
) => Promise<PickSpec<
  EdgeTarget<Edge, 'response', CallerRes>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>
>>;

type EdgeHandoffReturn<CallerRes, Edge> = Handoff<
  EdgeTarget<Edge, 'response', CallerRes>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>,
  CallerRes,
  AsKeySpec<CallerRes, EdgeSpec<Edge, 'response', 'provides'>>,
  EdgeConsumes<Edge, 'response'>
>;

type EdgeTargetMetaOf<Edge> = IntoEdgeTargetMeta<
  EdgeTarget<Edge, 'request', SameSpaceTarget>,
  EdgeTarget<Edge, 'response', SameSpaceTarget>,
  IsSameSpaceEdge<Edge> extends true ? EmptyRecord : EdgeSpec<Edge, 'request', 'provides'>,
  EdgeConsumes<Edge, 'request'>,
  EdgeSpec<Edge, 'response', 'needs'>,
  IsSameSpaceEdge<Edge> extends true ? EmptyRecord : EdgeSpec<Edge, 'response', 'provides'>,
  IsSameSpaceEdge<Edge> extends true ? readonly [] : EdgeConsumes<Edge, 'response'>
>;

// Request type handed into an `into` target: unconsumed pass-through keys keep
// their caller types, required/consumed-then-provided keys take the target type,
// and unconsumed optional-provided keys carry `CallerReq[K] | TargetReq[K]`.
type EdgeHandedOffReq<
  Meta extends IntoEdgeTargetMeta,
  CallerReq,
  TReq = ResolveSpace<Meta['targetReq'], CallerReq>,
  P extends KeySpec<TReq> = AsKeySpec<TReq, Meta['reqProvides']>,
  C extends string = Meta['reqConsumes'][number],
> = Simplify<
  Pick<CallerReq, Exclude<keyof CallerReq, (keyof P & string) | C>>
  & { [K in RequiredSpecKeys<TReq, P>]: TReq[K] }
  & { [K in Exclude<OptionalSpecKeys<TReq, P> & keyof CallerReq, C>]: CallerReq[K] | TReq[K] }
  & { [K in Exclude<OptionalSpecKeys<TReq, P>, Exclude<keyof CallerReq, C>>]?: TReq[K] }
>;

type ExpectedNeedValue<TRes, CallerRes, K extends keyof TRes, Overwrite> =
  K extends Overwrite ? TRes[K] : K extends keyof CallerRes ? TRes[K] & CallerRes[K] : never;

// Response type accepted from an `into` target: required needs must be present,
// consumed or required-provided keys may carry target types, and every other
// pass-through key must stay assignable to CallerRes (or be absent if foreign).
type EdgeExpectedTargetRes<
  Meta extends IntoEdgeTargetMeta,
  CallerRes,
  TRes = ResolveSpace<Meta['targetRes'], CallerRes>,
  RN extends KeySpec<TRes> = AsKeySpec<TRes, Meta['resNeeds']>,
  RP extends KeySpec<CallerRes> = AsKeySpec<CallerRes, Meta['resProvides']>,
  Overwrite extends string = Meta['resConsumes'][number] | (RequiredSpecKeys<CallerRes, RP> & string),
> = Simplify<
  { [K in RequiredSpecKeys<TRes, RN>]: ExpectedNeedValue<TRes, CallerRes, K, Overwrite> }
  & { [K in OptionalSpecKeys<TRes, RN>]?: ExpectedNeedValue<TRes, CallerRes, K, Overwrite> }
  & { [K in Exclude<KnownKeys<TRes>, keyof RN>]?: K extends Overwrite ? TRes[K] : K extends keyof CallerRes ? CallerRes[K] : never }
  & { [K in Exclude<KnownKeys<CallerRes>, KnownKeys<TRes> | keyof RN | Overwrite>]?: CallerRes[K] }
>;

type ReturnArm<Res, Ret> = Ret extends KeySpec<Res> ? PickSpec<Res, Ret> : never;

export interface SpaceOptions<Req, Res> {
  readonly streams?: {
    readonly request?: StreamExtractors<Req>;
    readonly response?: StreamExtractors<Res>;
  };
}

export interface Space<Req, Res, S = unknown> {
  readonly [SPACE_BRAND]: { readonly request: Req; readonly response: Res; readonly services: S };

  extend<ExtraReq = EmptyRecord, ExtraRes = EmptyRecord, ExtS extends S = S>(
    options?: SpaceOptions<MergeSpace<Req, ExtraReq>, MergeSpace<Res, ExtraRes>>,
  ): Space<MergeSpace<Req, ExtraReq>, MergeSpace<Res, ExtraRes>, ExtS>;

  // Dynamic `into` tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Res, Ret> | undefined = undefined,
    const Edge extends ValidatedIntoEdge<Req, Res, Edge> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns?: Ret;
    readonly into: DynamicIntoMarker<Edge>;
    readonly through?: never;
    readonly execute: (
      req: PickSpec<Req, ReqNeeds>,
      scope: StageScope<S, never, Readonly<Record<string, EdgeCallFn<Req, Res, ReqNeeds, Edge> | undefined>>>,
    ) => Promise<EdgeHandoffReturn<Res, Edge> | ReturnArm<Res, Ret>>;
  }): Tail<Req, Res, S, DynamicTailTarget<EdgeTargetMetaOf<Edge>>>;

  // Named `into` tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Res, Ret> | undefined = undefined,
    const Edges extends ValidatedIntoEdges<Req, Res, Edges> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns?: Ret;
    readonly into: Edges & ValidatedIntoEdges<Req, Res, Edges> & { readonly [DYNAMIC_INTO_BRAND]?: never };
    readonly through?: never;
    readonly execute: (
      req: PickSpec<Req, ReqNeeds>,
      scope: StageScope<S, never, { readonly [K in keyof Edges]: EdgeCallFn<Req, Res, ReqNeeds, Edges[K]> }>,
    ) => Promise<{ [K in keyof Edges]: EdgeHandoffReturn<Res, Edges[K]> }[keyof Edges] | ReturnArm<Res, Ret>>;
  }): Tail<Req, Res, S, NamedTailTargets<{ readonly [K in keyof Edges & string]: EdgeTargetMetaOf<Edges[K]> }>>;

  // `through` stage
  defineStage<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const ReqProvides extends ExactKeySpec<Req, ReqProvides> = EmptyRecord,
    const ReqConsumes extends ConsumesKey<Req> = readonly [],
    const ResNeeds extends ExactKeySpec<Res, ResNeeds> = EmptyRecord,
    const ResProvides extends ExactKeySpec<Res, ResProvides> = EmptyRecord,
    const ResConsumes extends ConsumesKey<Res> = readonly [],
    const Ret extends ExactKeySpec<Res, Ret> | undefined = undefined,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns?: Ret;
    readonly into?: never;
    readonly through: {
      readonly request?: { readonly needs?: never; readonly provides?: ReqProvides; readonly consumes?: ReqConsumes };
      readonly response?: { readonly needs?: ResNeeds; readonly provides?: ResProvides; readonly consumes?: ResConsumes };
    };
    readonly execute: (
      req: PickSpec<Req, ReqNeeds>,
      scope: StageScope<S, (req: Handoff<Req, ReqNeeds, Req, ReqProvides, ReqConsumes>) => Promise<PickSpec<Res, ResNeeds>>>,
    ) => Promise<Handoff<Res, ResNeeds, Res, ResProvides, ResConsumes> | ReturnArm<Res, Ret>>;
  }): Stage<Req, Res, S>;

  // Return-only tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Res, Ret> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns: Ret;
    readonly through?: never;
    readonly into?: never;
    readonly execute: (req: PickSpec<Req, ReqNeeds>, scope: StageScope<S>) => Promise<PickSpec<Res, Ret>>;
  }): Tail<Req, Res, S>;

  // Compose return-tail pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Req, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Res, ExitSpec>,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Req, Res, S>[];
    readonly tail: Tail<Req, Res, S>;
    readonly targets?: never;
  }): Pipeline<PickSpec<Req, EntrySpec>, PickSpec<Res, ExitSpec>, S>;

  // Compose named `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Req, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Res, ExitSpec>,
    EdgesMeta extends Record<string, IntoEdgeTargetMeta>,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Req, Res, S>[];
    readonly tail: Tail<Req, Res, S, NamedTailTargets<EdgesMeta>>;
    readonly targets: {
      readonly [K in keyof EdgesMeta]: PipelineTarget<
        EdgeHandedOffReq<EdgesMeta[K], Req>,
        EdgeExpectedTargetRes<EdgesMeta[K], Res>,
        S
      >;
    };
  }): Pipeline<PickSpec<Req, EntrySpec>, PickSpec<Res, ExitSpec>, S>;

  // Compose dynamic `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Req, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Res, ExitSpec>,
    TailKind extends DynamicTailTarget,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Req, Res, S>[];
    readonly tail: Tail<Req, Res, S, TailKind>;
    readonly targets: Readonly<Record<string, PipelineTarget<
      EdgeHandedOffReq<TailKind['edge'], Req>,
      UnionToIntersection<EdgeExpectedTargetRes<TailKind['edge'], Res>>,
      S
    >>>;
  }): Pipeline<PickSpec<Req, EntrySpec>, PickSpec<Res, ExitSpec>, S>;
}

const buildPipelineDescriptor = (
  space: SpaceInternal,
  name: string,
  rawSpec: Record<string, unknown>,
): PipelineInternal => {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('compose requires a non-empty pipeline name');
  }
  const entry = normalizeSpec(rawSpec.entry as Record<string, unknown> | undefined, `pipeline "${name}".entry`);
  const exit = normalizeSpec(rawSpec.exit as Record<string, unknown> | undefined, `pipeline "${name}".exit`);

  const stages: StageInternal[] = [];
  for (const rawStage of (rawSpec.stages as readonly unknown[] | undefined) ?? []) {
    const internal = getInternal(stageInternals, rawStage);
    if (internal === undefined) throw new Error(`Pipeline "${name}" stages contains an invalid stage`);
    if (internal.detail.kind !== 'through') {
      throw new Error(`Stage "${internal.name}" in pipeline "${name}" stages must be a through stage`);
    }
    stages.push(internal);
  }

  const tail = getInternal(stageInternals, rawSpec.tail);
  if (tail === undefined) throw new Error(`Pipeline "${name}" tail must be a valid tail stage`);
  if (tail.detail.kind === 'through') {
    throw new Error(`Stage "${tail.name}" in pipeline "${name}" tail cannot be a through stage`);
  }

  let targets: Readonly<Record<string, RawTargetRef>> | null = null;
  if (tail.detail.kind === 'return') {
    if (rawSpec.targets !== undefined) {
      throw new Error(`Pipeline "${name}" ending with return tail "${tail.name}" must not declare targets`);
    }
  } else {
    const rawTargets = rawSpec.targets as Record<string, unknown> | undefined;
    if (rawTargets === undefined || typeof rawTargets !== 'object' || rawTargets === null) {
      throw new Error(`Pipeline "${name}" ending with into tail "${tail.name}" must provide a targets map`);
    }
    const targetKeys = Object.keys(rawTargets);
    if (tail.detail.kind === 'into-named') {
      for (const edgeKey of tail.detail.edges.keys()) {
        if (!Object.hasOwn(rawTargets, edgeKey)) {
          throw new Error(`Missing target for into edge "${edgeKey}" on tail "${tail.name}" in pipeline "${name}"`);
        }
      }
      for (const targetKey of targetKeys) {
        if (!tail.detail.edges.has(targetKey)) {
          throw new Error(`Unexpected target "${targetKey}" not declared on into tail "${tail.name}" in pipeline "${name}"`);
        }
      }
    }
    const targetMap: Record<string, RawTargetRef> = {};
    for (const targetKey of targetKeys) {
      const ref = rawTargets[targetKey];
      if (getInternal(pipelineInternals, ref) === undefined && typeof ref !== 'function') {
        throw new Error(`Target "${targetKey}" in pipeline "${name}" must be a Pipeline or a thunk returning a Pipeline`);
      }
      targetMap[targetKey] = ref as RawTargetRef;
    }
    targets = Object.freeze(targetMap);
  }

  return { name, space, entry, exit, stages: Object.freeze(stages), tail, targets };
};

const createSpace = <Req, Res, S>(internal: SpaceInternal): Space<Req, Res, S> => {
  const space: Space<Req, Res, S> = {
    extend(options?: SpaceOptions<any, any>) {
      return createSpace({
        requestExtractors: normalizeExtractors(internal.requestExtractors, options?.streams?.request as Record<string, unknown> | undefined),
        responseExtractors: normalizeExtractors(internal.responseExtractors, options?.streams?.response as Record<string, unknown> | undefined),
      });
    },

    defineStage(rawDecl: Record<string, unknown>): Stage<any, any, any> | Tail<any, any, any, any> {
      const name = rawDecl.name as string;
      const hasThrough = rawDecl.through !== undefined;
      const hasInto = rawDecl.into !== undefined;
      if (hasThrough && hasInto) throw new Error(`Stage "${name}" cannot declare both through and into`);

      const needs = normalizeSpec(rawDecl.needs as Record<string, unknown> | undefined, `stage "${name}".needs`);
      const returnSpec = rawDecl.returns !== undefined
        ? normalizeSpec(rawDecl.returns as Record<string, unknown>, `stage "${name}".returns`)
        : null;

      let detail: StageInternalKind;
      if (hasThrough) {
        const rawThrough = rawDecl.through as Record<string, unknown>;
        detail = {
          kind: 'through',
          request: normalizeOutgoingRequest(rawThrough.request as Record<string, unknown> | undefined, `stage "${name}".through.request`),
          response: normalizeResponseEdge(rawThrough.response as Record<string, unknown> | undefined, `stage "${name}".through.response`),
        };
      } else if (hasInto) {
        const rawInto = rawDecl.into as Record<string, unknown>;
        if (DYNAMIC_INTO_BRAND in rawInto) {
          detail = {
            kind: 'into-dynamic',
            edge: normalizeIntoEdge((rawInto as unknown as DynamicIntoMarker<Record<string, unknown>>).edge, `stage "${name}".into(dynamic)`),
          };
        } else {
          const edgeNames = Object.keys(rawInto);
          if (edgeNames.length === 0) throw new Error(`Named into tail "${name}" must declare at least one edge`);
          const edges = new Map<string, NormalizedIntoEdge>();
          for (const edgeName of edgeNames) {
            edges.set(edgeName, normalizeIntoEdge(rawInto[edgeName] as Record<string, unknown>, `stage "${name}".into.${edgeName}`));
          }
          detail = { kind: 'into-named', edges };
        }
      } else {
        if (returnSpec === null) throw new Error(`Return tail "${name}" must declare returns`);
        detail = { kind: 'return' };
      }

      const stageHandle = Object.freeze({ name }) as unknown as Stage<any, any, any>;
      stageInternals.set(stageHandle, {
        name,
        needs,
        returnSpec,
        detail,
        execute: rawDecl.execute as StageInternal['execute'],
      });
      return stageHandle;
    },

    compose(name: string, rawSpec: Record<string, unknown>): Pipeline<any, any, any> {
      const descriptor = buildPipelineDescriptor(internal, name, rawSpec);
      const pipelineHandle = Object.freeze({ name: descriptor.name }) as unknown as Pipeline<any, any, any>;
      pipelineInternals.set(pipelineHandle, descriptor);
      return pipelineHandle;
    },
  } as Space<Req, Res, S>;

  spaceInternals.set(space, internal);
  return space;
};

export const defineSpace = <Req = EmptyRecord, Res = EmptyRecord, S = unknown>(
  options?: SpaceOptions<Req, Res>,
): Space<Req, Res, S> => createSpace<Req, Res, S>({
  requestExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.streams?.request as Record<string, unknown> | undefined),
  responseExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.streams?.response as Record<string, unknown> | undefined),
});
