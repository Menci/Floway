import type { Err, Ok, Result } from './result.ts';

export const required: unique symbol = Symbol('required');
export const optional: unique symbol = Symbol('optional');

export type Presence = typeof required | typeof optional;
export type KeySpec<Space> = { readonly [K in keyof Space]?: Presence };
export type ExactKeySpec<Space, Spec> = KeySpec<Space> & {
  readonly [K in keyof Spec]?: K extends keyof Space ? Presence : never;
};
export type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type EmptyRecord = Record<never, never>;
export type MergeSpace<Base, Extra> = Simplify<Omit<Base, keyof Extra> & Extra>;

type KnownKeys<T> = { [K in keyof T]: string extends K ? never : number extends K ? never : K }[keyof T];
type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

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

type HandoffValue<NeedSpace, ProvideSpace, Provides, K> =
  K extends keyof Provides & keyof ProvideSpace
    ? ProvideSpace[K]
    : K extends keyof NeedSpace ? NeedSpace[K] : never;

export type HandoffFacts<
  NeedSpace,
  Needs extends KeySpec<NeedSpace>,
  ProvideSpace,
  Provides extends KeySpec<ProvideSpace>,
  Consumes extends readonly string[],
  ReqKeys = RequiredSpecKeys<ProvideSpace, Provides> | Exclude<RequiredSpecKeys<NeedSpace, Needs>, Consumes[number]>,
> = Simplify<
  { [K in ReqKeys & PropertyKey]: HandoffValue<NeedSpace, ProvideSpace, Provides, K> }
  & {
    [K in Exclude<
      OptionalSpecKeys<ProvideSpace, Provides> | Exclude<OptionalSpecKeys<NeedSpace, Needs>, Consumes[number]>,
      ReqKeys
    >]?: HandoffValue<NeedSpace, ProvideSpace, Provides, K>;
  }
  & { [K in Exclude<Consumes[number], keyof Provides & string>]?: never }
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

export type BackgroundErrorContext =
  | 'discarded-call'
  | 'stream-drain'
  | 'unread-deferred'
  | 'pending-deferred'
  | 'detached-worker';

export interface WorkerScope<out S = unknown> {
  readonly services: S;
}

export interface RunOptions<S> {
  readonly services: S;
  readonly scopeServices?: (services: S, stageName: string) => S;
}

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly onBackgroundError?: (error: unknown, context: BackgroundErrorContext) => void;
  readonly strict?: boolean;
}

export interface HostScope {
  readonly signal: AbortSignal;
  read<T>(deferred: Deferred<T>): Promise<T>;
  read<T, E>(stream: ManagedStream<T, E>): StreamCursor<T, E>;
  readonly discard: (target: Promise<unknown> | ManagedStream<unknown, unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => { readonly discard: () => void };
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
  readonly createDeferred: <T>(factory: (scope: Self) => T | Promise<T>) => Deferred<T>;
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
type SameSpaceTarget = { readonly [SAME_SPACE_TARGET_BRAND]: true };

export interface IntoEdgeTargetMeta<
  TargetRq = unknown,
  TargetRs = unknown,
  ReqProvides = unknown,
  ReqConsumes extends readonly string[] = readonly string[],
  ResNeeds = unknown,
  ResProvides = unknown,
  ResConsumes extends readonly string[] = readonly string[],
> {
  readonly targetRq: TargetRq;
  readonly targetRs: TargetRs;
  readonly reqProvides: ReqProvides;
  readonly reqConsumes: ReqConsumes;
  readonly resNeeds: ResNeeds;
  readonly resProvides: ResProvides;
  readonly resConsumes: ResConsumes;
}

export interface NamedIntoStageKind<
  Edges extends Record<string, IntoEdgeTargetMeta> = Record<string, IntoEdgeTargetMeta>,
> {
  readonly kind: 'into-named';
  readonly edges: Edges;
}

export interface DynamicIntoStageKind<Edge extends IntoEdgeTargetMeta = IntoEdgeTargetMeta> {
  readonly kind: 'into-dynamic';
  readonly edge: Edge;
}

export type StageKind = 'through' | 'terminal' | NamedIntoStageKind | DynamicIntoStageKind;

export interface Stage<in Rq, in Rs, in S, out Kind extends StageKind = StageKind> {
  readonly name: string;
  readonly [STAGE_BRAND]: (rq: Rq, rs: Rs, services: S) => Kind;
}

export interface DynamicIntoMarker<Edge> {
  readonly [DYNAMIC_INTO_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicIntoMarker<Edge> => ({ [DYNAMIC_INTO_BRAND]: true, edge });

type AnyFactSpaceBrand = {
  readonly [FACT_SPACE_BRAND]: { readonly request: unknown; readonly response: unknown; readonly services: unknown };
};

type ResolveSpace<Space, Default> = Space extends SameSpaceTarget ? Default : Space;
type EdgeTarget<Edge, Dir extends 'request' | 'response', Fallback> =
  Edge extends { readonly target: { readonly [FACT_SPACE_BRAND]: Record<Dir, infer T> } } ? T : Fallback;
type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;
type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];
type AsKeySpec<Space, Spec> = Spec extends KeySpec<Space> ? Spec : EmptyRecord;
type IsSameSpaceEdge<Edge> = Edge extends { readonly target: AnyFactSpaceBrand } ? false : true;

export type ValidatedIntoEdge<CallerRq, CallerRs, Edge> = {
  readonly target?: AnyFactSpaceBrand;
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

export type ValidatedIntoEdges<CallerRq, CallerRs, Edges> = {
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
      scope: StageScope<S, never, Readonly<Record<string, EdgeCallFn<Rq, Rs, ReqNeeds, Edge> | undefined>>>,
    ) => Promise<EdgeHandoffReturn<Rs, Edge> | ReturnArmFacts<Rs, Ret>>;
  }): Stage<Rq, Rs, S, DynamicIntoStageKind<EdgeTargetMetaOf<Edge>>>;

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
      scope: StageScope<S, never, { readonly [K in keyof Edges]: EdgeCallFn<Rq, Rs, ReqNeeds, Edges[K]> }>,
    ) => Promise<{ [K in keyof Edges]: EdgeHandoffReturn<Rs, Edges[K]> }[keyof Edges] | ReturnArmFacts<Rs, Ret>>;
  }): Stage<Rq, Rs, S, NamedIntoStageKind<{ readonly [K in keyof Edges & string]: EdgeTargetMetaOf<Edges[K]> }>>;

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
      readonly request?: { readonly needs?: ReqNeeds; readonly provides?: ReqProvides; readonly consumes?: ReqConsumes };
      readonly response?: { readonly needs?: ResNeeds; readonly provides?: ResProvides; readonly consumes?: ResConsumes };
    };
    readonly execute: (
      facts: FactsFromSpec<Rq, ReqNeeds>,
      scope: StageScope<S, (facts: HandoffFacts<Rq, ReqNeeds, Rq, ReqProvides, ReqConsumes>) => Promise<FactsFromSpec<Rs, ResNeeds>>>,
    ) => Promise<HandoffFacts<Rs, ResNeeds, Rs, ResProvides, ResConsumes> | ReturnArmFacts<Rs, Ret>>;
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
    readonly execute: (facts: FactsFromSpec<Rq, ReqNeeds>, scope: StageScope<S>) => Promise<FactsFromSpec<Rs, Ret>>;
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
    EndingKind extends DynamicIntoStageKind,
  >(spec: {
    readonly entry: EntrySpec;
    readonly exit: ExitSpec;
    readonly stages?: readonly Stage<Rq, Rs, S, 'through'>[];
    readonly ending: Stage<Rq, Rs, S, EndingKind>;
    readonly targets: Readonly<Record<string, PipelineTarget<
      EdgeHandedOffRq<EndingKind['edge'], Rq>,
      UnionToIntersection<EdgeExpectedTargetRs<EndingKind['edge'], Rs>>,
      S
    >>>;
  }): Pipeline<FactsFromSpec<Rq, EntrySpec>, FactsFromSpec<Rs, ExitSpec>, S>;
}

// Internal runtime descriptors (not exported from the package index).

export type RawExtractor = (value: unknown) => ExtractedHandles;
export type ExtractorMap = ReadonlyMap<string, RawExtractor>;
export type NormalizedSpec = ReadonlyMap<string, Presence>;

export const EMPTY_SPEC: NormalizedSpec = new Map();
export const EMPTY_CONSUMES: readonly string[] = Object.freeze([]);
export const EMPTY_EXTRACTORS: ExtractorMap = new Map();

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
  readonly request: { readonly provides: NormalizedSpec; readonly consumes: readonly string[] };
  readonly response: NormalizedDirectionEdge;
}

export type StageInternalKind =
  | { readonly kind: 'terminal' }
  | { readonly kind: 'through'; readonly request: NormalizedDirectionEdge; readonly response: NormalizedDirectionEdge }
  | { readonly kind: 'into-named'; readonly edges: ReadonlyMap<string, NormalizedIntoEdge> }
  | { readonly kind: 'into-dynamic'; readonly edge: NormalizedIntoEdge };

export const edgeForTarget = (
  detail: Extract<StageInternalKind, { kind: 'into-named' | 'into-dynamic' }>,
  targetKey: string,
): NormalizedIntoEdge => (detail.kind === 'into-named' ? detail.edges.get(targetKey)! : detail.edge);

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
