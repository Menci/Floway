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
  FactSpaceInternal,
  NormalizedIntoEdge,
  PipelineInternal,
  RawTargetRef,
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
  FactsFromSpec,
  HandoffFacts,
  IntoEdgeTargetMeta,
  KeySpec,
  MergeSpace,
  NamedTailTargets,
  OptionalSpecKeys,
  Pipeline,
  PipelineTarget,
  RequiredSpecKeys,
  Simplify,
  Stage,
  StreamExtractors,
  Tail,
} from '../spec.ts';

declare const FACT_SPACE_BRAND: unique symbol;
declare const SAME_SPACE_TARGET_BRAND: unique symbol;

type KnownKeys<T> = { [K in keyof T]: string extends K ? never : number extends K ? never : K }[keyof T];
type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;
type SameSpaceTarget = { readonly [SAME_SPACE_TARGET_BRAND]: true };

type AnyFactSpaceBrand = {
  readonly [FACT_SPACE_BRAND]: { readonly request: unknown; readonly response: unknown; readonly services: unknown };
};

type ResolveSpace<Space, Default> = Space extends SameSpaceTarget ? Default : Space;
type EdgeTarget<Edge, Dir extends 'request' | 'response', Fallback> =
  Edge extends { readonly space: { readonly [FACT_SPACE_BRAND]: Record<Dir, infer T> } } ? T : Fallback;
type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;
type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];
type AsKeySpec<Space, Spec> = Spec extends KeySpec<Space> ? Spec : EmptyRecord;
type IsSameSpaceEdge<Edge> = Edge extends { readonly space: AnyFactSpaceBrand } ? false : true;

type ValidatedIntoEdge<CallerRq, CallerRs, Edge> = {
  readonly space?: AnyFactSpaceBrand;
  readonly request?: {
    readonly needs?: never;
    readonly provides?: ExactKeySpec<EdgeTarget<Edge, 'request', CallerRq>, EdgeSpec<Edge, 'request', 'provides'>>;
    readonly consumes?: ConsumesKey<CallerRq>;
  };
  readonly response?: {
    readonly needs?: ExactKeySpec<EdgeTarget<Edge, 'response', CallerRs>, EdgeSpec<Edge, 'response', 'needs'>>;
    readonly provides?: ExactKeySpec<CallerRs, EdgeSpec<Edge, 'response', 'provides'>>;
    readonly consumes?: ConsumesKey<EdgeTarget<Edge, 'response', CallerRs>>;
  };
};

type ValidatedIntoEdges<CallerRq, CallerRs, Edges> = {
  readonly [K in keyof Edges]: ValidatedIntoEdge<CallerRq, CallerRs, Edges[K]>;
};

type EdgeCallFn<CallerRq, CallerRs, ReqNeeds extends KeySpec<CallerRq>, Edge> = (
  facts: HandoffFacts<
    CallerRq,
    ReqNeeds,
    EdgeTarget<Edge, 'request', CallerRq>,
    AsKeySpec<EdgeTarget<Edge, 'request', CallerRq>, EdgeSpec<Edge, 'request', 'provides'>>,
    EdgeConsumes<Edge, 'request'>
  >,
) => Promise<FactsFromSpec<
  EdgeTarget<Edge, 'response', CallerRs>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRs>, EdgeSpec<Edge, 'response', 'needs'>>
>>;

type EdgeHandoffReturn<CallerRs, Edge> = HandoffFacts<
  EdgeTarget<Edge, 'response', CallerRs>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRs>, EdgeSpec<Edge, 'response', 'needs'>>,
  CallerRs,
  AsKeySpec<CallerRs, EdgeSpec<Edge, 'response', 'provides'>>,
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
// and unconsumed optional-provided keys carry `CallerRq[K] | TargetRq[K]`.
type EdgeHandedOffRq<
  Meta extends IntoEdgeTargetMeta,
  CallerRq,
  TRq = ResolveSpace<Meta['targetRq'], CallerRq>,
  P extends KeySpec<TRq> = AsKeySpec<TRq, Meta['reqProvides']>,
  C extends string = Meta['reqConsumes'][number],
> = Simplify<
  Pick<CallerRq, Exclude<keyof CallerRq, (keyof P & string) | C>>
  & { [K in RequiredSpecKeys<TRq, P>]: TRq[K] }
  & { [K in Exclude<OptionalSpecKeys<TRq, P> & keyof CallerRq, C>]: CallerRq[K] | TRq[K] }
  & { [K in Exclude<OptionalSpecKeys<TRq, P>, Exclude<keyof CallerRq, C>>]?: TRq[K] }
>;

type ExpectedNeedValue<TRs, CallerRs, K extends keyof TRs, Overwrite> =
  K extends Overwrite ? TRs[K] : K extends keyof CallerRs ? TRs[K] & CallerRs[K] : never;

// Response type accepted from an `into` target: required needs must be present,
// consumed or required-provided keys may carry target types, and every other
// pass-through key must stay assignable to CallerRs (or be absent if foreign).
type EdgeExpectedTargetRs<
  Meta extends IntoEdgeTargetMeta,
  CallerRs,
  TRs = ResolveSpace<Meta['targetRs'], CallerRs>,
  RN extends KeySpec<TRs> = AsKeySpec<TRs, Meta['resNeeds']>,
  RP extends KeySpec<CallerRs> = AsKeySpec<CallerRs, Meta['resProvides']>,
  Overwrite extends string = Meta['resConsumes'][number] | (RequiredSpecKeys<CallerRs, RP> & string),
> = Simplify<
  { [K in RequiredSpecKeys<TRs, RN>]: ExpectedNeedValue<TRs, CallerRs, K, Overwrite> }
  & { [K in OptionalSpecKeys<TRs, RN>]?: ExpectedNeedValue<TRs, CallerRs, K, Overwrite> }
  & { [K in Exclude<KnownKeys<TRs>, keyof RN>]?: K extends Overwrite ? TRs[K] : K extends keyof CallerRs ? CallerRs[K] : never }
  & { [K in Exclude<KnownKeys<CallerRs>, KnownKeys<TRs> | keyof RN | Overwrite>]?: CallerRs[K] }
>;

type ReturnArmFacts<Rs, Ret> = Ret extends KeySpec<Rs> ? FactsFromSpec<Rs, Ret> : never;

export interface FactSpaceOptions<Rq, Rs> {
  readonly streams?: {
    readonly request?: StreamExtractors<Rq>;
    readonly response?: StreamExtractors<Rs>;
  };
}

export interface FactSpace<Rq, Rs, S = unknown> {
  readonly [FACT_SPACE_BRAND]: { readonly request: Rq; readonly response: Rs; readonly services: S };

  extend<ExtraRq = EmptyRecord, ExtraRs = EmptyRecord, ExtS extends S = S>(
    options?: FactSpaceOptions<MergeSpace<Rq, ExtraRq>, MergeSpace<Rs, ExtraRs>>,
  ): FactSpace<MergeSpace<Rq, ExtraRq>, MergeSpace<Rs, ExtraRs>, ExtS>;

  // Dynamic `into` tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> | undefined = undefined,
    const Edge extends ValidatedIntoEdge<Rq, Rs, Edge> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns?: Ret;
    readonly into: DynamicIntoMarker<Edge>;
    readonly through?: never;
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, never, Readonly<Record<string, EdgeCallFn<Rq, Rs, ReqNeeds, Edge> | undefined>>>,
    ) => Promise<EdgeHandoffReturn<Rs, Edge> | ReturnArmFacts<Rs, Ret>>;
  }): Tail<Rq, Rs, S, DynamicTailTarget<EdgeTargetMetaOf<Edge>>>;

  // Named `into` tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> | undefined = undefined,
    const Edges extends ValidatedIntoEdges<Rq, Rs, Edges> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns?: Ret;
    readonly into: Edges & ValidatedIntoEdges<Rq, Rs, Edges> & { readonly [DYNAMIC_INTO_BRAND]?: never };
    readonly through?: never;
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, never, { readonly [K in keyof Edges]: EdgeCallFn<Rq, Rs, ReqNeeds, Edges[K]> }>,
    ) => Promise<{ [K in keyof Edges]: EdgeHandoffReturn<Rs, Edges[K]> }[keyof Edges] | ReturnArmFacts<Rs, Ret>>;
  }): Tail<Rq, Rs, S, NamedTailTargets<{ readonly [K in keyof Edges & string]: EdgeTargetMetaOf<Edges[K]> }>>;

  // `through` stage
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const ReqProvides extends ExactKeySpec<Rq, ReqProvides> = EmptyRecord,
    const ReqConsumes extends ConsumesKey<Rq> = readonly [],
    const ResNeeds extends ExactKeySpec<Rs, ResNeeds> = EmptyRecord,
    const ResProvides extends ExactKeySpec<Rs, ResProvides> = EmptyRecord,
    const ResConsumes extends ConsumesKey<Rs> = readonly [],
    const Ret extends ExactKeySpec<Rs, Ret> | undefined = undefined,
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
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, (facts: HandoffFacts<Rq, ReqNeeds, Rq, ReqProvides, ReqConsumes>) => Promise<FactsFromSpec<Rs, ResNeeds>>>,
    ) => Promise<HandoffFacts<Rs, ResNeeds, Rs, ResProvides, ResConsumes> | ReturnArmFacts<Rs, Ret>>;
  }): Stage<Rq, Rs, S>;

  // Return-only tail
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly needs?: ReqNeeds;
    readonly returns: Ret;
    readonly through?: never;
    readonly into?: never;
    readonly execute: (facts: FactsFromSpec<Rq, ReqNeeds>, scope: StageScope<S>) => Promise<FactsFromSpec<Rs, Ret>>;
  }): Tail<Rq, Rs, S>;

  // Compose return-tail pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S>[];
    readonly tail: Tail<Rq, Rs, S>;
    readonly targets?: never;
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;

  // Compose named `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
    EdgesMeta extends Record<string, IntoEdgeTargetMeta>,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S>[];
    readonly tail: Tail<Rq, Rs, S, NamedTailTargets<EdgesMeta>>;
    readonly targets: {
      readonly [K in keyof EdgesMeta]: PipelineTarget<
        EdgeHandedOffRq<EdgesMeta[K], Rq>,
        EdgeExpectedTargetRs<EdgesMeta[K], Rs>,
        S
      >;
    };
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;

  // Compose dynamic `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
    TailKind extends DynamicTailTarget,
  >(name: string, spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S>[];
    readonly tail: Tail<Rq, Rs, S, TailKind>;
    readonly targets: Readonly<Record<string, PipelineTarget<
      EdgeHandedOffRq<TailKind['edge'], Rq>,
      UnionToIntersection<EdgeExpectedTargetRs<TailKind['edge'], Rs>>,
      S
    >>>;
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;
}

const buildPipelineDescriptor = (
  space: FactSpaceInternal,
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

const createFactSpace = <Rq, Rs, S>(internal: FactSpaceInternal): FactSpace<Rq, Rs, S> => {
  const space: FactSpace<Rq, Rs, S> = {
    extend(options?: FactSpaceOptions<any, any>) {
      return createFactSpace({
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
  } as FactSpace<Rq, Rs, S>;

  spaceInternals.set(space, internal);
  return space;
};

export const defineFacts = <Rq = EmptyRecord, Rs = EmptyRecord, S = unknown>(
  options?: FactSpaceOptions<Rq, Rs>,
): FactSpace<Rq, Rs, S> => createFactSpace<Rq, Rs, S>({
  requestExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.streams?.request as Record<string, unknown> | undefined),
  responseExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.streams?.response as Record<string, unknown> | undefined),
});
