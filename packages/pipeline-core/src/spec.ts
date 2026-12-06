import type { Stream } from './stream.ts';

export const required: unique symbol = Symbol('required');
export const optional: unique symbol = Symbol('optional');

export type Presence = typeof required | typeof optional;
export type NormalizedSpec = ReadonlyMap<string, Presence>;
export type KeySpec<T> = { readonly [K in keyof T]?: Presence };
export type ExactKeySpec<T, Spec> = KeySpec<T> & {
  readonly [K in keyof Spec]?: K extends keyof T ? Presence : never;
};
export type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type EmptyRecord = Record<never, never>;
export type MergeSpace<Base, Extra> = Simplify<Omit<Base, keyof Extra> & Extra>;

export type RequiredSpecKeys<T, Spec extends KeySpec<T>> = {
  [K in keyof Spec & keyof T]-?: [Spec[K]] extends [typeof required] ? K : never;
}[keyof Spec & keyof T];

export type OptionalSpecKeys<T, Spec extends KeySpec<T>> = {
  [K in keyof Spec & keyof T]-?: [Spec[K]] extends [typeof optional] ? K : never;
}[keyof Spec & keyof T];

export type PickSpec<T, Spec extends KeySpec<T>> = Simplify<
  { [K in RequiredSpecKeys<T, Spec>]: T[K] }
  & { [K in OptionalSpecKeys<T, Spec>]?: T[K] }
>;

export type ConsumesKey<T> = readonly (keyof T & string)[];

type HandoffValue<NeedT, ProvideT, Provides, K> =
  K extends keyof Provides & keyof ProvideT
    ? ProvideT[K]
    : K extends keyof NeedT ? NeedT[K] : never;

export type Handoff<
  NeedT,
  Needs extends KeySpec<NeedT>,
  ProvideT,
  Provides extends KeySpec<ProvideT>,
  Consumes extends readonly string[],
  ReqKeys = RequiredSpecKeys<ProvideT, Provides> | Exclude<RequiredSpecKeys<NeedT, Needs>, Consumes[number]>,
> = Simplify<
  { [K in ReqKeys & PropertyKey]: HandoffValue<NeedT, ProvideT, Provides, K> }
  & {
    [K in Exclude<
      OptionalSpecKeys<ProvideT, Provides> | Exclude<OptionalSpecKeys<NeedT, Needs>, Consumes[number]>,
      ReqKeys
    >]?: HandoffValue<NeedT, ProvideT, Provides, K>;
  }
  & { [K in Exclude<Consumes[number], keyof Provides & string>]?: never }
>;

export type ExtractedStreams = Stream<unknown, unknown> | readonly Stream<unknown, unknown>[] | null | undefined;
export type StreamExtractors<T> = {
  readonly [K in keyof T]?: (value: NonNullable<T[K]>) => ExtractedStreams;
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
  TargetReq = unknown,
  TargetRes = unknown,
  ReqProvides = unknown,
  ReqConsumes extends readonly string[] = readonly string[],
  ResNeeds = unknown,
  ResProvides = unknown,
  ResConsumes extends readonly string[] = readonly string[],
> {
  readonly targetReq: TargetReq;
  readonly targetRes: TargetRes;
  readonly reqProvides: ReqProvides;
  readonly reqConsumes: ReqConsumes;
  readonly resNeeds: ResNeeds;
  readonly resProvides: ResProvides;
  readonly resConsumes: ResConsumes;
}

export interface NamedTailTargets<
  Edges extends Record<string, IntoEdgeTargetMeta> = Record<string, IntoEdgeTargetMeta>,
> {
  readonly edges: Edges;
}

export interface DynamicTailTarget<
  Edge extends IntoEdgeTargetMeta = IntoEdgeTargetMeta,
> {
  readonly edge: Edge;
}

export interface Stage<in Req, in Res, in S> {
  readonly name: string;
  readonly [STAGE_BRAND]: (req: Req, res: Res, services: S) => void;
}

export interface Tail<in Req, in Res, in S, out Targets = never> {
  readonly name: string;
  readonly [TAIL_BRAND]: (req: Req, res: Res, services: S) => Targets;
}

export interface DynamicIntoMarker<Edge> {
  readonly [DYNAMIC_INTO_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicIntoMarker<Edge> => ({
  [DYNAMIC_INTO_BRAND]: true,
  edge,
});
