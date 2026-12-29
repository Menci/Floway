import type { CallOptions } from '../scope.ts';
import type {
  AnySpace,
  EmptyRecord,
  KeySlice,
  PassthroughRequest,
  PassthroughResponse,
  PickTypedSpec,
  Pipeline,
  PipelineTarget,
  RequiredTypedKeys,
  Simplify,
  Space,
  Step,
  Tail,
  TypedHandoff,
  TypedKeySlice,
  TypedKeySpec,
} from '../spec.ts';

type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type DistributivePick<T, K extends PropertyKey> = [K] extends [never]
  ? EmptyRecord
  : T extends unknown ? Pick<T, K & keyof T> : never;
type KeysOf<T> = T extends unknown ? keyof T & string : never;
type DistributiveKeySlice<T> = T extends unknown ? KeySlice<T> : never;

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

type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;

export type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];

export type EdgeCallFn<ReqNeeds, Edge, SProvides = never> = (
  req: PassthroughRequest<TypedHandoff<
    ReqNeeds,
    EdgeSpec<Edge, 'request', 'provides'>,
    EdgeConsumes<Edge, 'request'>
  >>,
  options?: CallOptions<SProvides>,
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
  TypedKeySlice<EdgeSpec<Edge, 'request', 'provides'>> extends UnionToIntersection<
    DistributiveKeySlice<DistributivePick<TIn, keyof EdgeSpec<Edge, 'request', 'provides'>>>
  >
    ? (Exclude<EdgeConsumes<Edge, 'request'>[number], RequiredTypedKeys<EdgeSpec<Edge, 'request', 'provides'>> & string> & RequiredKeysOf<TIn> extends never
        ? Target
        : never)
    : never;

type EdgeTargetReqRead<Edge, TIn> = UnionToIntersection<DistributiveKeySlice<PassthroughTargetIn<Edge, TIn>>>;
type EdgeTargetReqKeys<Edge, TIn> = RequiredKeysOf<PassthroughTargetIn<Edge, TIn>>;
type EdgeTargetResWrite<Edge, TOut> =
  | TypedKeySlice<EdgeSpec<Edge, 'response', 'provides'>>
  | DistributiveKeySlice<PassthroughTargetOut<Edge, TOut>>;
type EdgeTargetResKeys<Edge, TOut> =
  | (keyof EdgeSpec<Edge, 'response', 'provides'> & string)
  | KeysOf<PassthroughTargetOut<Edge, TOut>>;

export interface StaticBranch<
  in OwnReqRead,
  out OwnReqKeys extends string,
  out OwnResWrite,
  out OwnResKeys extends string,
  in S,
  Edges extends Readonly<Record<string, BranchEdgeDecl>>,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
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
      readonly [K in keyof Edges]: NoInfer<ValidTargetForEdge<
        Edges[K],
        TargetInOf<Targets[K]>,
        PipelineTarget<any, PickTypedSpec<EdgeSpec<Edges[K], 'response', 'needs'>>, any>
      >>;
    },
  ) => Tail<
    OwnReqRead & UnionToIntersection<{ [K in keyof Edges]: EdgeTargetReqRead<Edges[K], TargetInOf<Targets[K]>> }[keyof Edges]>,
    OwnReqKeys | { [K in keyof Edges]: EdgeTargetReqKeys<Edges[K], TargetInOf<Targets[K]>> }[keyof Edges],
    OwnResWrite | { [K in keyof Edges]: EdgeTargetResWrite<Edges[K], TargetOutOf<Targets[K]>> }[keyof Edges],
    OwnResKeys | { [K in keyof Edges]: EdgeTargetResKeys<Edges[K], TargetOutOf<Targets[K]>> }[keyof Edges],
    S & UnionToIntersection<{ [K in keyof Edges]: TargetSOf<Targets[K]> }[keyof Edges]>,
    SWrite,
    SWriteKeys
  >;
}

type DynamicBranchTargets<Edge extends BranchEdgeDecl, TIn, TOut, TS> =
  & Readonly<Record<string, PipelineTarget<TIn, TOut, TS>>>
  & Readonly<Record<string, NoInfer<ValidTargetForEdge<Edge, TIn, PipelineTarget<TIn, TOut, TS>>>>>;

export interface DynamicBranch<
  in OwnReqRead,
  out OwnReqKeys extends string,
  out OwnResWrite,
  out OwnResKeys extends string,
  in S,
  Edge extends BranchEdgeDecl,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
> {
  readonly name: string;
  readonly to: <
    TIn = EmptyRecord,
    TOut extends PickTypedSpec<EdgeSpec<Edge, 'response', 'needs'>> = PickTypedSpec<EdgeSpec<Edge, 'response', 'needs'>>,
    TS = unknown,
  >(
    targets:
      | DynamicBranchTargets<Edge, TIn, TOut, TS>
      | (() => DynamicBranchTargets<Edge, TIn, TOut, TS>),
  ) => Tail<
    OwnReqRead & EdgeTargetReqRead<Edge, TIn>,
    OwnReqKeys | EdgeTargetReqKeys<Edge, TIn>,
    OwnResWrite | EdgeTargetResWrite<Edge, TOut>,
    OwnResKeys | EdgeTargetResKeys<Edge, TOut>,
    S & TS,
    SWrite,
    SWriteKeys
  >;
}

type ServiceWriteTarget<S> = [unknown] extends [S] ? EmptyRecord : KeySlice<S>;
type ServiceWriteTargetKeys<S> = [unknown] extends [S] ? never : keyof S & string;

export type SpaceStep<Req, Res, S> = Step<
  KeySlice<Req>,
  KeySlice<Req>,
  keyof Req & string,
  KeySlice<Res>,
  KeySlice<Res>,
  keyof Res & string,
  S,
  ServiceWriteTarget<S>,
  ServiceWriteTargetKeys<S>
>;

export type SpaceTail<Req, Res, S> = Tail<
  KeySlice<Req>,
  keyof Req & string,
  KeySlice<Res>,
  keyof Res & string,
  S,
  ServiceWriteTarget<S>,
  ServiceWriteTargetKeys<S>
>;

// Validates either a regular `Tail` stage (terminal or bound branch) or a
// composed `Pipeline` used directly as an unconditional tail continuation.
// Required request keys and every response key (required or optional) of the
// sub-pipeline must exist in the enclosing composed Space dictionary; every
// shared key (including optional request keys present in both) must have
// `KeySlice`-compatible value types and a compatible service contract.
export type SpaceComposeTail<Req, Res, S, Candidate> =
  [Candidate] extends [Pipeline<infer SubReq, infer SubRes, any>]
    ? (Exclude<RequiredKeysOf<SubReq>, keyof Req & string> extends never
        ? (Exclude<KeysOf<SubRes>, keyof Res & string> extends never
            ? ([KeySlice<Req>] extends [KeySlice<SubReq>]
                ? ([DistributiveKeySlice<SubRes>] extends [KeySlice<Res>]
                    ? Pipeline<never, unknown, S>
                    : never)
                : never)
            : never)
        : never)
    : SpaceTail<Req, Res, S>;

export type SpaceBranch<Req, Res, S> =
  | StaticBranch<
    KeySlice<Req>,
    keyof Req & string,
    KeySlice<Res>,
    keyof Res & string,
    S,
    any,
    ServiceWriteTarget<S>,
    ServiceWriteTargetKeys<S>
  >
  | DynamicBranch<
    KeySlice<Req>,
    keyof Req & string,
    KeySlice<Res>,
    keyof Res & string,
    S,
    any,
    ServiceWriteTarget<S>,
    ServiceWriteTargetKeys<S>
  >;

type SpaceReq<Sp> = Sp extends Space<infer Req, any, any> ? Req : never;
type SpaceRes<Sp> = Sp extends Space<any, infer Res, any> ? Res : never;
type SpaceServices<Sp> = Sp extends Space<any, any, infer S> ? S : unknown;

export type MergedSpaceReq<Spaces extends readonly AnySpace[], Acc = EmptyRecord> =
  Spaces extends readonly [infer Head extends AnySpace, ...infer Rest extends readonly AnySpace[]]
    ? MergedSpaceReq<Rest, Acc & SpaceReq<Head>>
    : Simplify<Acc>;

export type MergedSpaceRes<Spaces extends readonly AnySpace[], Acc = EmptyRecord> =
  Spaces extends readonly [infer Head extends AnySpace, ...infer Rest extends readonly AnySpace[]]
    ? MergedSpaceRes<Rest, Acc & SpaceRes<Head>>
    : Simplify<Acc>;

export type MergedSpaceServices<Spaces extends readonly AnySpace[], Acc = unknown> =
  Spaces extends readonly [infer Head extends AnySpace, ...infer Rest extends readonly AnySpace[]]
    ? MergedSpaceServices<Rest, Acc & SpaceServices<Head>>
    : Acc;

export type DisjointSpaces<
  Spaces extends readonly AnySpace[],
  SeenReq extends PropertyKey = never,
  SeenRes extends PropertyKey = never,
> = Spaces extends readonly [infer Head extends AnySpace, ...infer Rest extends readonly AnySpace[]]
  ? (keyof SpaceReq<Head> & SeenReq) extends never
      ? (keyof SpaceRes<Head> & SeenRes) extends never
          ? DisjointSpaces<Rest, SeenReq | keyof SpaceReq<Head>, SeenRes | keyof SpaceRes<Head>>
          : readonly ['Duplicate response key across composed spaces:', keyof SpaceRes<Head> & SeenRes]
      : readonly ['Duplicate request key across composed spaces:', keyof SpaceReq<Head> & SeenReq]
  : unknown;
