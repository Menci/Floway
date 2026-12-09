import type {
  EmptyRecord,
  ExactKeySlice,
  ExactKeySpec,
  PartialKeySlice,
  PassthroughRequest,
  PassthroughResponse,
  PickSpec,
  PickTypedSpec,
  Pipeline,
  PipelineTarget,
  RequiredTypedKeys,
  Simplify,
  Step,
  Tail,
  TypedHandoff,
  TypedKeySpec,
  WriteTypedSlice,
} from '../spec.ts';

type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type KeysOf<T> = T extends unknown ? keyof T & string : never;
type DistributiveExactKeySlice<T> = T extends unknown ? ExactKeySlice<T> : never;
type DistributivePartialKeySlice<T> = T extends unknown ? PartialKeySlice<T> : never;

type RequiredKeysOf<T> = T extends unknown
  ? {
    [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? never : K;
  }[keyof T] & string
  : never;

export interface BranchEdgeDecl {
  readonly request?: {
    readonly needs?: never;
    readonly provides?: TypedKeySpec;
    readonly consumes?: readonly string[];
  };
  readonly response?: {
    readonly needs?: TypedKeySpec;
    readonly provides?: TypedKeySpec;
    readonly consumes?: readonly string[];
  };
}

export type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;

export type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];

export type EdgeCallFn<ReqNeeds, Edge> = (
  req: PassthroughRequest<TypedHandoff<
    ReqNeeds,
    EdgeSpec<Edge, 'request', 'provides'>,
    EdgeConsumes<Edge, 'request'>
  >>,
) => Promise<PassthroughResponse<PickTypedSpec<EdgeSpec<Edge, 'response', 'needs'>>>>;

export type EdgeHandoffReturn<Edge> = TypedHandoff<
  EdgeSpec<Edge, 'response', 'needs'>,
  EdgeSpec<Edge, 'response', 'provides'>,
  EdgeConsumes<Edge, 'response'>
>;

type TargetInOf<T> = T extends PipelineTarget<infer I, any, any> ? I : never;
type TargetOutOf<T> = T extends PipelineTarget<any, infer O, any> ? O : never;
type TargetSOf<T> = T extends PipelineTarget<any, any, infer S> ? S : never;

type EdgeGuaranteedReqReplaced<Edge> =
  (RequiredTypedKeys<EdgeSpec<Edge, 'request', 'provides'>> & string) | EdgeConsumes<Edge, 'request'>[number];

type EdgeGuaranteedResReplaced<Edge> =
  (RequiredTypedKeys<EdgeSpec<Edge, 'response', 'provides'>> & string) | EdgeConsumes<Edge, 'response'>[number];

type PassthroughTargetIn<Edge, TIn> = DistributiveOmit<TIn, EdgeGuaranteedReqReplaced<Edge>>;
type PassthroughTargetOut<Edge, TOut> = DistributiveOmit<TOut, EdgeGuaranteedResReplaced<Edge>>;

// Evaluates to `Target` when edge-provided request values fit `TIn` and no
// consumed-without-reprovide key is required by `TIn`; evaluates to `never` at
// the outer target slot (outside contravariant `Pipeline<in Req>`) otherwise.
type ValidTargetForEdge<Edge, TIn, Target> =
  WriteTypedSlice<EdgeSpec<Edge, 'request', 'provides'>> extends PartialKeySlice<Pick<TIn, keyof EdgeSpec<Edge, 'request', 'provides'> & keyof TIn>>
    ? (Exclude<EdgeConsumes<Edge, 'request'>[number], keyof EdgeSpec<Edge, 'request', 'provides'> & string> & RequiredKeysOf<TIn> extends never
        ? Target
        : never)
    : never;

export interface StaticBranch<
  in OwnReqRead = any,
  out OwnReqKeys extends string = any,
  out OwnResWrite = any,
  out OwnResKeys extends string = any,
  in S = any,
  Edges extends Readonly<Record<string, BranchEdgeDecl>> = Readonly<Record<string, BranchEdgeDecl>>,
> {
  readonly name: string;
  readonly to: <
    const Targets extends {
      readonly [K in keyof Edges]: PipelineTarget<
        any,
        PickTypedSpec<EdgeSpec<Edges[K], 'response', 'needs'>>,
        any
      >;
    },
  >(
    targets: Targets & {
      readonly [K in keyof Edges]: ValidTargetForEdge<
        Edges[K],
        NoInfer<TargetInOf<Targets[K]>>,
        PipelineTarget<any, PickTypedSpec<EdgeSpec<Edges[K], 'response', 'needs'>>, any>
      >;
    },
  ) => Tail<
    OwnReqRead & UnionToIntersection<{ [K in keyof Edges]: UnionToIntersection<DistributivePartialKeySlice<PassthroughTargetIn<Edges[K], TargetInOf<Targets[K]>>>> }[keyof Edges]>,
    OwnReqKeys | { [K in keyof Edges]: RequiredKeysOf<PassthroughTargetIn<Edges[K], TargetInOf<Targets[K]>>> }[keyof Edges],
    OwnResWrite | { [K in keyof Edges]: WriteTypedSlice<EdgeSpec<Edges[K], 'response', 'provides'>> | DistributiveExactKeySlice<PassthroughTargetOut<Edges[K], TargetOutOf<Targets[K]>>> }[keyof Edges],
    OwnResKeys | { [K in keyof Edges]: (keyof EdgeSpec<Edges[K], 'response', 'provides'> & string) | KeysOf<PassthroughTargetOut<Edges[K], TargetOutOf<Targets[K]>>> }[keyof Edges],
    S & UnionToIntersection<{ [K in keyof Edges]: TargetSOf<Targets[K]> }[keyof Edges]>
  >;
}

export interface DynamicBranch<
  in OwnReqRead = any,
  out OwnReqKeys extends string = any,
  out OwnResWrite = any,
  out OwnResKeys extends string = any,
  in S = any,
  Edge extends BranchEdgeDecl = BranchEdgeDecl,
> {
  readonly name: string;
  readonly to: <
    TIn = EmptyRecord,
    TOut extends PickTypedSpec<EdgeSpec<Edge, 'response', 'needs'>> = PickTypedSpec<EdgeSpec<Edge, 'response', 'needs'>>,
    TS = unknown,
  >(
    targets: Readonly<Record<string, PipelineTarget<TIn, TOut, TS>>>
      & Readonly<Record<string, ValidTargetForEdge<Edge, NoInfer<TIn>, PipelineTarget<TIn, TOut, TS>>>>,
  ) => Tail<
    OwnReqRead & UnionToIntersection<DistributivePartialKeySlice<PassthroughTargetIn<Edge, TIn>>>,
    OwnReqKeys | RequiredKeysOf<PassthroughTargetIn<Edge, TIn>>,
    OwnResWrite | WriteTypedSlice<EdgeSpec<Edge, 'response', 'provides'>> | DistributiveExactKeySlice<PassthroughTargetOut<Edge, TOut>>,
    OwnResKeys | (keyof EdgeSpec<Edge, 'response', 'provides'> & string) | KeysOf<PassthroughTargetOut<Edge, TOut>>,
    S & TS
  >;
}

export type SpaceStep<Req, Res, S> = Step<
  ExactKeySlice<Req>,
  PartialKeySlice<Req>,
  keyof Req & string,
  ExactKeySlice<Res>,
  PartialKeySlice<Res>,
  keyof Res & string,
  S
>;

export type SpaceTail<Req, Res, S> = Tail<
  ExactKeySlice<Req>,
  keyof Req & string,
  PartialKeySlice<Res>,
  keyof Res & string,
  S
>;

export type SpaceBranch<Req, Res, S> =
  | StaticBranch<ExactKeySlice<Req>, keyof Req & string, PartialKeySlice<Res>, keyof Res & string, S, any>
  | DynamicBranch<ExactKeySlice<Req>, keyof Req & string, PartialKeySlice<Res>, keyof Res & string, S, any>;

type RejectOverlap<Base, Extra> = {
  readonly [K in keyof Extra]: K extends keyof Base ? never : Extra[K];
};

// Pure schema/validation space: derives extended schemas with disjoint keys via
// `extend()`, validates stage slice compatibility and pipeline shape at
// `compose()`, and pairs with `compile()` for whole-graph data-flow checks.
export interface Space<Req, Res, S = unknown> {
  extend<
    ExtraReq extends RejectOverlap<Req, ExtraReq> = EmptyRecord,
    ExtraRes extends RejectOverlap<Res, ExtraRes> = EmptyRecord,
    ExtS extends S = S,
  >(): Space<Simplify<Req & ExtraReq>, Simplify<Res & ExtraRes>, ExtS>;

  compose<
    const ReqSpec extends ExactKeySpec<Req, ReqSpec>,
    const ResSpec extends ExactKeySpec<Res, ResSpec>,
  >(name: string, spec: {
    readonly request: ReqSpec;
    readonly response: ResSpec;
    readonly stages: readonly [...SpaceStep<Req, Res, S>[], SpaceTail<Req, Res, S>];
  }): Pipeline<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S>;
}
