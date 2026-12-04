import type { Logger, LogSink } from './log.ts';
import type { Err, Ok, Result } from './result.ts';

export const required: unique symbol = Symbol('required');
export const optional: unique symbol = Symbol('optional');

export type Presence = typeof required | typeof optional;

export type KeySpec<Space> = {
  readonly [K in keyof Space]?: Presence;
};

export type ExactKeySpec<Space, Spec> = KeySpec<Space> & {
  readonly [K in keyof Spec]?: K extends keyof Space ? Presence : never;
};

export type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type EmptyRecord = Record<never, never>;

export type MergeSpace<Base, Extra> = Simplify<Omit<Base, keyof Extra> & Extra>;

export type RequiredSpecKeys<Space, Spec extends KeySpec<Space>> = {
  [K in keyof Spec & keyof Space]-?: [Spec[K]] extends [typeof required] ? K : never;
}[keyof Spec & keyof Space];

export type OptionalSpecKeys<Space, Spec extends KeySpec<Space>> = {
  [K in keyof Spec & keyof Space]-?: [Spec[K]] extends [typeof optional] ? K : never;
}[keyof Spec & keyof Space];

export type FactsFromSpec<Space, Spec extends KeySpec<Space>> = Simplify<
  { [K in RequiredSpecKeys<Space, Spec>]: Space[K] }
  & { [K in OptionalSpecKeys<Space, Spec>]?: Space[K] }
>;

export type ConsumesKey<Space> = readonly (keyof Space & string)[];

export type HandoffFacts<
  NeedSpace,
  Needs extends KeySpec<NeedSpace>,
  ProvideSpace,
  Provides extends KeySpec<ProvideSpace>,
  Consumes extends readonly string[],
> = Simplify<
  {
    [K in
      | RequiredSpecKeys<ProvideSpace, Provides>
      | Exclude<RequiredSpecKeys<NeedSpace, Needs>, Consumes[number]>
    ]: K extends keyof Provides & keyof ProvideSpace
      ? ProvideSpace[K]
      : K extends keyof NeedSpace
        ? NeedSpace[K]
        : never;
  }
  & {
    [K in Exclude<
      | OptionalSpecKeys<ProvideSpace, Provides>
      | Exclude<OptionalSpecKeys<NeedSpace, Needs>, Consumes[number]>,
      | RequiredSpecKeys<ProvideSpace, Provides>
      | Exclude<RequiredSpecKeys<NeedSpace, Needs>, Consumes[number]>
    >]?: K extends keyof Provides & keyof ProvideSpace
      ? ProvideSpace[K]
      : K extends keyof NeedSpace
        ? NeedSpace[K]
        : never;
  }
  & {
    [K in Exclude<Consumes[number], keyof Provides & string>]?: never;
  }
>;

declare const MANAGED_STREAM_BRAND: unique symbol;
declare const DEFERRED_BRAND: unique symbol;
declare const STAGE_BRAND: unique symbol;
declare const PIPELINE_BRAND: unique symbol;
declare const ENTRY_BRAND: unique symbol;
declare const FACT_SPACE_BRAND: unique symbol;
declare const SAME_SPACE_TARGET_BRAND: unique symbol;

export const DYNAMIC_INTO_BRAND: unique symbol = Symbol('dynamicInto');

export interface ManagedStream<out T, out E = never> {
  readonly [MANAGED_STREAM_BRAND]: { readonly value: T; readonly error: E };
}

export interface Deferred<out T> {
  readonly [DEFERRED_BRAND]: { readonly value: T };
}

export type Handle = ManagedStream<unknown, unknown> | Deferred<unknown>;

export type ExtractedHandles = Handle | readonly Handle[] | null | undefined;

export type HandleExtractors<Space> = {
  readonly [K in keyof Space]?: (value: NonNullable<Space[K]>) => ExtractedHandles;
};

export interface StreamCursor<T, E> extends AsyncIterable<Result<T, E>> {
  readonly next: () => Promise<IteratorResult<Result<T, E>, void>>;
  readonly discard: () => void;
  readonly [Symbol.asyncIterator]: () => AsyncIterator<Result<T, E>, void, undefined>;
}

export interface WorkerScope<out S = unknown> {
  readonly log: Logger;
  readonly services: S;
}

export interface AbortHandle {
  readonly discard: () => void;
}

export interface RunOptions<S> {
  readonly services: S;
}

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly log?: LogSink;
}

export interface HostScope {
  readonly signal: AbortSignal;
  read<T>(deferred: Deferred<T>): Promise<T>;
  read<T, E>(stream: ManagedStream<T, E>): StreamCursor<T, E>;
  readonly discard: (target: Promise<unknown> | ManagedStream<unknown, unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => AbortHandle;
  readonly run: <I, O, S>(entry: Entry<I, O, S>, facts: NoInfer<I>, options: RunOptions<NoInfer<S>>) => Promise<O>;
}

export interface RootHostScope extends HostScope {
  readonly close: () => void;
}

type ResultOk<R> = R extends Ok<infer T> ? T : never;
type ResultErr<R> = R extends Err<infer E> ? E : never;

export interface ProducerScopeBase<S, Self extends HostScope & WorkerScope<S>> extends HostScope, WorkerScope<S> {
  readonly detach: (worker: (scope: WorkerScope<S>) => void | Promise<void>) => void;
  readonly createStream: <Item extends Result<any, any> = never>(
    factory: (scope: Self) => AsyncIterable<Item>,
  ) => ManagedStream<ResultOk<Item>, ResultErr<Item>>;
  readonly wrapStream: <TIn, EIn, Item extends Result<any, any> = never>(
    source: ManagedStream<TIn, EIn>,
    factory: (cursor: StreamCursor<TIn, EIn>, scope: Self) => AsyncIterable<Item>,
  ) => ManagedStream<ResultOk<Item>, ResultErr<Item>>;
  readonly createDeferred: <T>(
    factory: (scope: Self) => T | Promise<T>,
  ) => Deferred<T>;
}

export type ProducerScope<S = unknown> = ProducerScopeBase<S, ProducerScope<S>>;

export type StageScope<S, Next = never, Into = never> =
  ProducerScopeBase<S, StageScope<S, Next, Into>>
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([Into] extends [never] ? unknown : { readonly into: Into });

export interface Pipeline<in I, out O, in S> {
  readonly [PIPELINE_BRAND]: (input: I, services: S) => O;
}

export interface Entry<in out I, out O, in S> {
  readonly [ENTRY_BRAND]: {
    readonly accept: (input: I, services: S) => O;
    readonly exactInput: () => I;
  };
}

export type PipelineTarget<I, O, S> = Pipeline<I, O, S> | (() => Pipeline<I, O, S>);

export interface SameSpaceTarget {
  readonly [SAME_SPACE_TARGET_BRAND]: true;
}

export interface IntoEdgeTargetMeta<TargetRq = unknown, ResNeeds = unknown> {
  readonly targetRq: TargetRq;
  readonly resNeeds: ResNeeds;
}

export interface NamedIntoStageKind<
  Edges extends Record<string, IntoEdgeTargetMeta> = Record<string, IntoEdgeTargetMeta>,
> {
  readonly kind: 'into-named';
  readonly edges: Edges;
}

export interface DynamicIntoStageKind<
  Edge extends IntoEdgeTargetMeta = IntoEdgeTargetMeta,
> {
  readonly kind: 'into-dynamic';
  readonly edge: Edge;
}

export type StageKind =
  | 'through'
  | 'terminal'
  | NamedIntoStageKind
  | DynamicIntoStageKind;

export interface Stage<in Rq, in Rs, in S, out Kind extends StageKind = StageKind> {
  readonly name: string;
  readonly [STAGE_BRAND]: (rq: Rq, rs: Rs, services: S) => Kind;
}

export interface DynamicIntoMarker<Edge> {
  readonly [DYNAMIC_INTO_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicIntoMarker<Edge> => ({
  [DYNAMIC_INTO_BRAND]: true,
  edge,
});

type ResolveTargetRq<TargetRq, SpaceRq> = TargetRq extends SameSpaceTarget ? SpaceRq : TargetRq;

interface AnyFactSpaceBrand {
  readonly [FACT_SPACE_BRAND]: { readonly request: unknown; readonly response: unknown; readonly services: unknown };
}

type EdgeTargetRq<Edge, DefaultRq> =
  Edge extends { readonly target: { readonly [FACT_SPACE_BRAND]: { readonly request: infer TRq } } } ? TRq : DefaultRq;

type EdgeTargetRs<Edge, DefaultRs> =
  Edge extends { readonly target: { readonly [FACT_SPACE_BRAND]: { readonly response: infer TRs } } } ? TRs : DefaultRs;

type EdgeTargetRqMeta<Edge> =
  Edge extends { readonly target: { readonly [FACT_SPACE_BRAND]: { readonly request: infer TRq } } } ? TRq : SameSpaceTarget;

type EdgeReqProvides<Edge> =
  Edge extends { readonly request: { readonly provides: infer P } } ? P : EmptyRecord;

type EdgeReqConsumes<Edge> =
  Edge extends { readonly request: { readonly consumes: infer C extends readonly string[] } } ? C : readonly [];

type EdgeResNeeds<Edge> =
  Edge extends { readonly response: { readonly needs: infer N } } ? N : EmptyRecord;

type EdgeResProvides<Edge> =
  Edge extends { readonly response: { readonly provides: infer P } } ? P : EmptyRecord;

type EdgeResConsumes<Edge> =
  Edge extends { readonly response: { readonly consumes: infer C extends readonly string[] } } ? C : readonly [];

type AsKeySpec<Space, Spec> = Spec extends KeySpec<Space> ? Spec : EmptyRecord;

export type ValidatedIntoEdge<CallerRq, CallerRs, Edge> = {
  readonly target?: AnyFactSpaceBrand;
  readonly request?: {
    readonly needs?: never;
    readonly provides?: ExactKeySpec<EdgeTargetRq<Edge, CallerRq>, EdgeReqProvides<Edge>>;
    readonly consumes?: ConsumesKey<CallerRq>;
  };
  readonly response?: {
    readonly needs?: ExactKeySpec<EdgeTargetRs<Edge, CallerRs>, EdgeResNeeds<Edge>>;
    readonly provides?: ExactKeySpec<CallerRs, EdgeResProvides<Edge>>;
    readonly consumes?: ConsumesKey<EdgeTargetRs<Edge, CallerRs>>;
  };
};

export type ValidatedIntoEdges<CallerRq, CallerRs, Edges> = {
  readonly [K in keyof Edges]: ValidatedIntoEdge<CallerRq, CallerRs, Edges[K]>;
};

type EdgeCallFn<CallerRq, CallerRs, ReqNeeds extends KeySpec<CallerRq>, Edge> = (
  facts: HandoffFacts<
    CallerRq,
    ReqNeeds,
    EdgeTargetRq<Edge, CallerRq>,
    AsKeySpec<EdgeTargetRq<Edge, CallerRq>, EdgeReqProvides<Edge>>,
    EdgeReqConsumes<Edge>
  >,
) => Promise<FactsFromSpec<EdgeTargetRs<Edge, CallerRs>, AsKeySpec<EdgeTargetRs<Edge, CallerRs>, EdgeResNeeds<Edge>>>>;

type EdgeHandoffReturn<CallerRs, Edge> = HandoffFacts<
  EdgeTargetRs<Edge, CallerRs>,
  AsKeySpec<EdgeTargetRs<Edge, CallerRs>, EdgeResNeeds<Edge>>,
  CallerRs,
  AsKeySpec<CallerRs, EdgeResProvides<Edge>>,
  EdgeResConsumes<Edge>
>;

type EdgeTargetMetaOf<CallerRs, Edge> = IntoEdgeTargetMeta<
  EdgeTargetRqMeta<Edge>,
  FactsFromSpec<EdgeTargetRs<Edge, CallerRs>, AsKeySpec<EdgeTargetRs<Edge, CallerRs>, EdgeResNeeds<Edge>>>
>;

type NamedIntoScope<CallerRq, CallerRs, ReqNeeds extends KeySpec<CallerRq>, Edges> = {
  readonly [K in keyof Edges]: EdgeCallFn<CallerRq, CallerRs, ReqNeeds, Edges[K]>;
};

type DynamicIntoScope<CallerRq, CallerRs, ReqNeeds extends KeySpec<CallerRq>, Edge> = Readonly<
  Record<string, EdgeCallFn<CallerRq, CallerRs, ReqNeeds, Edge> | undefined>
>;

type ReturnArmFacts<Rs, Ret> = Ret extends KeySpec<Rs> ? FactsFromSpec<Rs, Ret> : never;

type NamedIntoReturn<CallerRs, Edges, Ret> =
  | { [K in keyof Edges]: EdgeHandoffReturn<CallerRs, Edges[K]> }[keyof Edges]
  | ReturnArmFacts<CallerRs, Ret>;

type DynamicIntoReturn<CallerRs, Edge, Ret> =
  | EdgeHandoffReturn<CallerRs, Edge>
  | ReturnArmFacts<CallerRs, Ret>;

type ThroughReturn<
  Rs,
  ResNeeds extends KeySpec<Rs>,
  ResProvides extends KeySpec<Rs>,
  ResConsumes extends readonly string[],
  Ret,
> =
  | HandoffFacts<Rs, ResNeeds, Rs, ResProvides, ResConsumes>
  | ReturnArmFacts<Rs, Ret>;

type NamedIntoMetaMap<CallerRs, Edges> = {
  readonly [K in keyof Edges & string]: EdgeTargetMetaOf<CallerRs, Edges[K]>;
};

export interface FactSpaceOptions<Rq, Rs> {
  readonly request?: HandleExtractors<Rq>;
  readonly response?: HandleExtractors<Rs>;
}

export interface FactSpace<Rq, Rs, S = unknown> {
  readonly [FACT_SPACE_BRAND]: { readonly request: Rq; readonly response: Rs; readonly services: S };

  extend<ExtraRq = EmptyRecord, ExtraRs = EmptyRecord, ExtS extends S = S>(
    options?: FactSpaceOptions<MergeSpace<Rq, ExtraRq>, MergeSpace<Rs, ExtraRs>>,
  ): FactSpace<MergeSpace<Rq, ExtraRq>, MergeSpace<Rs, ExtraRs>, ExtS>;

  // Dynamic `into` stage
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> | undefined = undefined,
    const Edge extends ValidatedIntoEdge<Rq, Rs, Edge> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: { readonly needs?: ReqNeeds };
    readonly return?: Ret;
    readonly into: DynamicIntoMarker<Edge>;
    readonly through?: never;
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, never, DynamicIntoScope<Rq, Rs, ReqNeeds, Edge>>,
    ) => Promise<DynamicIntoReturn<Rs, Edge, Ret>>;
  }): Stage<Rq, Rs, S, DynamicIntoStageKind<EdgeTargetMetaOf<Rs, Edge>>>;

  // Named `into` stage
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> | undefined = undefined,
    const Edges extends ValidatedIntoEdges<Rq, Rs, Edges> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: { readonly needs?: ReqNeeds };
    readonly return?: Ret;
    readonly into: Edges & ValidatedIntoEdges<Rq, Rs, Edges> & { readonly [DYNAMIC_INTO_BRAND]?: never };
    readonly through?: never;
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, never, NamedIntoScope<Rq, Rs, ReqNeeds, Edges>>,
    ) => Promise<NamedIntoReturn<Rs, Edges, Ret>>;
  }): Stage<Rq, Rs, S, NamedIntoStageKind<NamedIntoMetaMap<Rs, Edges>>>;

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
    readonly request?: never;
    readonly return?: Ret;
    readonly into?: never;
    readonly through: {
      readonly request?: {
        readonly needs?: ReqNeeds;
        readonly provides?: ReqProvides;
        readonly consumes?: ReqConsumes;
      };
      readonly response?: {
        readonly needs?: ResNeeds;
        readonly provides?: ResProvides;
        readonly consumes?: ResConsumes;
      };
    };
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<
        S,
        (facts: HandoffFacts<Rq, ReqNeeds, Rq, ReqProvides, ReqConsumes>) => Promise<FactsFromSpec<Rs, ResNeeds>>,
        never
      >,
    ) => Promise<ThroughReturn<Rs, ResNeeds, ResProvides, ResConsumes, Ret>>;
  }): Stage<Rq, Rs, S, 'through'>;

  // Terminal stage
  defineStage<
    const ReqNeeds extends ExactKeySpec<Rq, ReqNeeds> = EmptyRecord,
    const Ret extends ExactKeySpec<Rs, Ret> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: { readonly needs?: ReqNeeds };
    readonly return: Ret;
    readonly through?: never;
    readonly into?: never;
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, never, never>,
    ) => Promise<FactsFromSpec<Rs, Ret>>;
  }): Stage<Rq, Rs, S, 'terminal'>;

  // Compose terminal pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
  >(spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S, 'through'>[];
    readonly ending: Stage<Rq, Rs, S, 'terminal'>;
    readonly targets?: never;
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;

  // Compose named `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
    EdgesMeta extends Record<string, IntoEdgeTargetMeta>,
  >(spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S, 'through'>[];
    readonly ending: Stage<Rq, Rs, S, NamedIntoStageKind<EdgesMeta>>;
    readonly targets: {
      readonly [K in keyof EdgesMeta]: PipelineTarget<
        ResolveTargetRq<EdgesMeta[K]['targetRq'], Rq>,
        EdgesMeta[K]['resNeeds'],
        S
      >;
    };
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;

  // Compose dynamic `into` pipeline
  compose<
    const EntrySpec extends ExactKeySpec<Rq, EntrySpec>,
    const ExitSpec extends ExactKeySpec<Rs, ExitSpec>,
    EdgeMeta extends IntoEdgeTargetMeta,
  >(spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S, 'through'>[];
    readonly ending: Stage<Rq, Rs, S, DynamicIntoStageKind<EdgeMeta>>;
    readonly targets: Readonly<Record<string, PipelineTarget<
      ResolveTargetRq<EdgeMeta['targetRq'], Rq>,
      EdgeMeta['resNeeds'],
      S
    >>>;
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;
}

// Internal runtime descriptors (not exported from the package index).

export type RawExtractor = (value: unknown) => ExtractedHandles;
export type ExtractorMap = ReadonlyMap<string, RawExtractor>;
export type NormalizedSpec = ReadonlyMap<string, Presence>;

export interface FactSpaceInternal {
  readonly requestExtractors: ExtractorMap;
  readonly responseExtractors: ExtractorMap;
}

export interface NormalizedDirectionEdge {
  readonly needs: NormalizedSpec;
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface NormalizedIntoEdge {
  readonly targetSpace: FactSpaceInternal | null;
  readonly request: {
    readonly provides: NormalizedSpec;
    readonly consumes: readonly string[];
  };
  readonly response: NormalizedDirectionEdge;
}

export type StageInternalKind =
  | { readonly kind: 'terminal' }
  | {
    readonly kind: 'through';
    readonly request: NormalizedDirectionEdge;
    readonly response: NormalizedDirectionEdge;
  }
  | {
    readonly kind: 'into-named';
    readonly edges: ReadonlyMap<string, NormalizedIntoEdge>;
  }
  | {
    readonly kind: 'into-dynamic';
    readonly edge: NormalizedIntoEdge;
  };

export interface StageInternal {
  readonly name: string;
  readonly requestNeeds: NormalizedSpec;
  readonly returnSpec: NormalizedSpec | null;
  readonly detail: StageInternalKind;
  readonly execute: (facts: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;
}

export type RawTargetRef = Pipeline<any, any, any> | (() => Pipeline<any, any, any>);

export interface PipelineInternal {
  readonly space: FactSpaceInternal;
  readonly entry: NormalizedSpec;
  readonly exit: NormalizedSpec;
  readonly stages: readonly StageInternal[];
  readonly ending: StageInternal;
  readonly targets: Readonly<Record<string, RawTargetRef>> | null;
  readonly reqAvailAtEnding: NormalizedSpec;
}

export interface EntryInternal {
  readonly pipeline: PipelineInternal;
  readonly resolvedTargets: ReadonlyMap<PipelineInternal, ReadonlyMap<string, PipelineInternal>>;
}

export const spaceInternals = new WeakMap<object, FactSpaceInternal>();
export const stageInternals = new WeakMap<object, StageInternal>();
export const pipelineInternals = new WeakMap<object, PipelineInternal>();
export const entryInternals = new WeakMap<object, EntryInternal>();
