import type { Stream } from './stream.ts';

export const required: unique symbol = Symbol('required');
export const optional: unique symbol = Symbol('optional');

export type Presence = typeof required | typeof optional;
export type NormalizedSpec = ReadonlyMap<string, Presence>;
export type KeySpec<Space> = { readonly [K in keyof Space]?: Presence };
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

export type ExtractedStreams = Stream<unknown, unknown> | readonly Stream<unknown, unknown>[] | null | undefined;
export type StreamExtractors<Space> = {
  readonly [K in keyof Space]?: (value: NonNullable<Space[K]>) => ExtractedStreams;
};
export type RawExtractor = (value: unknown) => ExtractedStreams;
export type ExtractorMap = ReadonlyMap<string, RawExtractor>;

declare const STAGE_BRAND: unique symbol;
declare const TAIL_BRAND: unique symbol;
declare const PIPELINE_BRAND: unique symbol;
declare const COMPILED_PIPELINE_BRAND: unique symbol;

export const DYNAMIC_INTO_BRAND: unique symbol = Symbol('dynamicInto');

export interface Pipeline<in I, out O, in S> {
  readonly name: string;
  readonly [PIPELINE_BRAND]: (input: I, services: S) => O;
}

export interface CompiledPipeline<in out I, out O, in S> {
  readonly name: string;
  readonly [COMPILED_PIPELINE_BRAND]: {
    readonly accept: (input: I, services: S) => O;
    readonly exactInput: () => I;
  };
}

export type PipelineTarget<I, O, S> = Pipeline<I, O, S> | (() => Pipeline<I, O, S>);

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

export interface NamedTailTargets<
  Edges extends Record<string, IntoEdgeTargetMeta> = Record<string, IntoEdgeTargetMeta>,
> {
  readonly kind: 'into-named';
  readonly edges: Edges;
}

export interface DynamicTailTarget<Edge extends IntoEdgeTargetMeta = IntoEdgeTargetMeta> {
  readonly kind: 'into-dynamic';
  readonly edge: Edge;
}

export interface Stage<in Rq, in Rs, in S> {
  readonly name: string;
  readonly [STAGE_BRAND]: (rq: Rq, rs: Rs, services: S) => void;
}

export interface Tail<in Rq, in Rs, in S, out Targets = never> {
  readonly name: string;
  readonly [TAIL_BRAND]: (rq: Rq, rs: Rs, services: S) => Targets;
}

export interface DynamicIntoMarker<Edge> {
  readonly [DYNAMIC_INTO_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicIntoMarker<Edge> => ({ [DYNAMIC_INTO_BRAND]: true, edge });
