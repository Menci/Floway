// `needs`, `provides`, and `consumes` are compile-time and assertions-mode
// contracts; each stage constructs and returns its own exact object keys
// (branch calls shallow-project onto `targetPipeline.request`). Request and
// response occupy separate namespaces so downstream request values remain
// scoped to forward execution. Every stage factory fixes its `needs`,
// `provides`, and `consumes` declarations statically at definition time so
// callers and the compiler see one invariant data-flow port signature per
// stage identity; distinct port contracts belong to distinct stages.

const SLOT_KIND: unique symbol = Symbol('slotKind');
const SERVICE_BRAND: unique symbol = Symbol('serviceMarker');
declare const SLOT_TYPE: unique symbol;
declare const MISSING_TYPE_ARG: unique symbol;

export interface MissingTypeArg {
  readonly [MISSING_TYPE_ARG]: 'Pass an explicit type argument, e.g. required<MyType>()';
}

export interface AnyTypedSlot {
  readonly [SLOT_KIND]: 'required' | 'optional';
}

export interface RequiredSlot<T> extends AnyTypedSlot {
  readonly [SLOT_KIND]: 'required';
  readonly [SLOT_TYPE]: (value: T) => T;
}

export interface OptionalSlot<T> extends AnyTypedSlot {
  readonly [SLOT_KIND]: 'optional';
  readonly [SLOT_TYPE]: (value: T) => T;
}

export type TypedKeySpec = { readonly [K: string]: AnyTypedSlot };

export interface AnyServiceMarker {
  readonly [SERVICE_BRAND]: true;
}

export interface ServiceMarker<S> extends AnyServiceMarker {
  readonly [SLOT_TYPE]: (services: S) => S;
}

export interface ServiceEdgeDecl {
  readonly needs?: AnyServiceMarker;
  readonly provides?: AnyServiceMarker;
}

export type StageServiceDecl = AnyServiceMarker | ServiceEdgeDecl;

export const REQUIRED_SLOT = Object.freeze({ [SLOT_KIND]: 'required' as const });
export const OPTIONAL_SLOT = Object.freeze({ [SLOT_KIND]: 'optional' as const });
export const SERVICE_MARKER = Object.freeze({ [SERVICE_BRAND]: true as const });

// Call `required<T>()` / `optional<T>()` to declare typed key slots on stages;
// pass the `required` / `optional` function references directly in `compose()`
// where the composed Spaces already supply every key's type.
export const required = <T = MissingTypeArg>(): RequiredSlot<T> =>
  REQUIRED_SLOT as unknown as RequiredSlot<T>;

export const optional = <T = MissingTypeArg>(): OptionalSlot<T> =>
  OPTIONAL_SLOT as unknown as OptionalSlot<T>;

export const service = <S = MissingTypeArg>(): ServiceMarker<S> =>
  SERVICE_MARKER as unknown as ServiceMarker<S>;

export type ComposePresence = typeof required | typeof optional;
export type SlotPresence = 'required' | 'optional';
export type NormalizedSpec = ReadonlyMap<string, SlotPresence>;
export type KeySpec<T> = { readonly [K in keyof T]?: ComposePresence };
export type ExactKeySpec<T, Spec> = KeySpec<T> & {
  readonly [K in keyof Spec]?: K extends keyof T ? ComposePresence : never;
};
export type Simplify<T> = { [K in keyof T]: T[K] } & {};
export type EmptyRecord = Record<never, never>;

// Internal slice key remapping (`$${K}`) isolates structural read/write slice
// assignability from `Object.prototype` members (`toString`, `valueOf`, etc.)
// so spaces containing prototype-named keys never collide with empty slices.
export type KeySlice<T> = Simplify<{ readonly [K in keyof T as `$${K & string}`]?: T[K] }>;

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

type SlotValue<Slot> =
  Slot extends RequiredSlot<infer T>
    ? T
    : Slot extends OptionalSlot<infer T>
      ? T
      : never;

export type ServiceOf<M> = M extends ServiceMarker<infer S> ? S : unknown;

export type ServiceNeedsOf<D> =
  D extends ServiceMarker<infer S>
    ? S
    : D extends { readonly needs: ServiceMarker<infer S> }
      ? S
      : unknown;

export type ServiceProvidesOf<D> =
  D extends { readonly provides: ServiceMarker<infer P> }
    ? P
    : never;

export type ServiceWriteSlice<P> =
  [P] extends [never] ? Record<never, never> : KeySlice<P>;

export type ServiceWriteKeys<P> =
  [P] extends [never] ? never : keyof P & string;

type IsValidServiceProvides<P> =
  [unknown] extends [P]
    ? false
    : [P] extends [object]
        ? ([keyof P & string] extends [never] ? false : true)
        : false;

export type ValidServiceDecl<D> =
  D extends { readonly provides: ServiceMarker<infer P> }
    ? (IsValidServiceProvides<P> extends true ? unknown : { readonly provides: never })
    : unknown;

export type RequiredTypedKeys<Spec> = {
  [K in keyof Spec]-?: Spec[K] extends RequiredSlot<any> ? K : never;
}[keyof Spec];

export type OptionalTypedKeys<Spec> = {
  [K in keyof Spec]-?: Spec[K] extends OptionalSlot<any> ? K : never;
}[keyof Spec];

export type PickTypedSpec<Spec> = Simplify<
  { [K in RequiredTypedKeys<Spec>]: SlotValue<Spec[K]> }
  & { [K in OptionalTypedKeys<Spec>]?: SlotValue<Spec[K]> }
>;

export type TypedKeySlice<Spec> = Simplify<{ readonly [K in keyof Spec as `$${K & string}`]?: SlotValue<Spec[K]> }>;

type TypedHandoffValue<Needs, Provides, K> =
  K extends keyof Provides
    ? SlotValue<Provides[K]>
    : K extends keyof Needs
      ? SlotValue<Needs[K]>
      : never;

type TypedHandoffExpanded<
  Needs,
  Provides,
  Consumes extends readonly string[],
  ReqKeys = RequiredTypedKeys<Provides> | Exclude<RequiredTypedKeys<Needs>, Consumes[number]>,
> = Simplify<
  { [K in ReqKeys & PropertyKey]: TypedHandoffValue<Needs, Provides, K> }
  & {
    [K in Exclude<
      OptionalTypedKeys<Provides> | Exclude<OptionalTypedKeys<Needs>, Consumes[number]>,
      ReqKeys
    >]?: TypedHandoffValue<Needs, Provides, K>;
  }
  & { [K in Exclude<Consumes[number], keyof Provides & string>]?: never }
>;

export type TypedHandoff<
  Needs,
  Provides,
  Consumes extends readonly string[],
> = [keyof Provides, Consumes[number]] extends [never, never]
  ? PickTypedSpec<Needs>
  : TypedHandoffExpanded<Needs, Provides, Consumes>;

// Compile-time phantom brands preserving open-set pass-through carriers across
// step and branch handoffs; read only by the TypeScript type checker.
declare const REQUEST_PASSTHROUGH: unique symbol;
declare const RESPONSE_PASSTHROUGH: unique symbol;

export type PassthroughRequest<T> = Simplify<T & { readonly [REQUEST_PASSTHROUGH]: true }>;
export type PassthroughResponse<T> = Simplify<T & { readonly [RESPONSE_PASSTHROUGH]: true }>;

declare const SPACE_BRAND: unique symbol;
declare const STEP_BRAND: unique symbol;
declare const TAIL_BRAND: unique symbol;
declare const PIPELINE_BRAND: unique symbol;
declare const COMPILED_PIPELINE_BRAND: unique symbol;

export const DYNAMIC_TARGET_BRAND: unique symbol = Symbol('dynamicTarget');

// Pure schema/vocabulary token declaring a cohesive set of request/response
// keys and optional service requirements; composed pairwise-disjointly at
// `compose()`.
export interface Space<Req, Res, S = unknown> {
  readonly [SPACE_BRAND]: () => readonly [Req, Res, S];
}

export type AnySpace = Space<any, any, any>;

// `Pipeline` is contravariant in `Req` and `S` and covariant in `Res` so
// composed pipelines connect cleanly across branch boundaries.
export interface Pipeline<in Req, out Res, in S> {
  readonly name: string;
  readonly [PIPELINE_BRAND]: (request: Req, services: S) => Res;
}

export interface CompiledPipeline<in out Req, out Res, in S> {
  readonly name: string;
  readonly [COMPILED_PIPELINE_BRAND]: {
    readonly accept: (request: Req, services: S) => Res;
    readonly exactRequest: () => Req;
  };
}

export type PipelineTarget<Req, Res, S> = Pipeline<Req, Res, S> | (() => Pipeline<Req, Res, S>);

// Stages carry only the exact key slices they read (`in`), write (`out`), and
// touch (`out` key unions) alongside their contravariant service requirement
// (`in SRead`) and optional covariant service-override write slice
// (`out SWrite`, `out SWriteKeys`). `compose()` validates every stage's
// read/write slices against the composed Space dictionary with exact
// directional soundness.
export interface Step<
  in ReqRead,
  out ReqWrite,
  out ReqKeys extends string,
  in ResRead,
  out ResWrite,
  out ResKeys extends string,
  in SRead,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
> {
  readonly name: string;
  readonly [STEP_BRAND]: (reqRead: ReqRead, resRead: ResRead, services: SRead) => [
    ReqWrite,
    ReqKeys,
    ResWrite,
    ResKeys,
    SWrite,
    SWriteKeys,
  ];
}

export interface Tail<
  in ReqRead,
  out ReqKeys extends string,
  out ResWrite,
  out ResKeys extends string,
  in SRead,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
> {
  readonly name: string;
  readonly [TAIL_BRAND]: (reqRead: ReqRead, services: SRead) => [
    ReqKeys,
    ResWrite,
    ResKeys,
    SWrite,
    SWriteKeys,
  ];
}

class SpaceHandle<Req, Res, S> implements Space<Req, Res, S> {
  declare readonly [SPACE_BRAND]: () => readonly [Req, Res, S];
  constructor() {
    Object.freeze(this);
  }
}

class StepHandle<
  in ReqRead,
  out ReqWrite,
  out ReqKeys extends string,
  in ResRead,
  out ResWrite,
  out ResKeys extends string,
  in SRead,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
> implements Step<ReqRead, ReqWrite, ReqKeys, ResRead, ResWrite, ResKeys, SRead, SWrite, SWriteKeys> {
  declare readonly [STEP_BRAND]: (reqRead: ReqRead, resRead: ResRead, services: SRead) => [
    ReqWrite,
    ReqKeys,
    ResWrite,
    ResKeys,
    SWrite,
    SWriteKeys,
  ];
  readonly name: string;
  constructor(name: string) {
    this.name = name;
    Object.freeze(this);
  }
}

class TailHandle<
  in ReqRead,
  out ReqKeys extends string,
  out ResWrite,
  out ResKeys extends string,
  in SRead,
  out SWrite = Record<never, never>,
  out SWriteKeys extends string = never,
> implements Tail<ReqRead, ReqKeys, ResWrite, ResKeys, SRead, SWrite, SWriteKeys> {
  declare readonly [TAIL_BRAND]: (reqRead: ReqRead, services: SRead) => [
    ReqKeys,
    ResWrite,
    ResKeys,
    SWrite,
    SWriteKeys,
  ];
  readonly name: string;
  constructor(name: string) {
    this.name = name;
    Object.freeze(this);
  }
}

class PipelineHandle<in Req, out Res, in S> implements Pipeline<Req, Res, S> {
  declare readonly [PIPELINE_BRAND]: (request: Req, services: S) => Res;
  readonly name: string;
  constructor(name: string) {
    this.name = name;
    Object.freeze(this);
  }
}

class CompiledPipelineHandle<in out Req, out Res, in S> implements CompiledPipeline<Req, Res, S> {
  declare readonly [COMPILED_PIPELINE_BRAND]: {
    readonly accept: (request: Req, services: S) => Res;
    readonly exactRequest: () => Req;
  };
  readonly name: string;
  constructor(name: string) {
    this.name = name;
    Object.freeze(this);
  }
}

export const createSpaceHandle = <Req, Res, S>(): Space<Req, Res, S> =>
  new SpaceHandle();

export const createStepHandle = <
  ReqRead,
  ReqWrite,
  ReqKeys extends string,
  ResRead,
  ResWrite,
  ResKeys extends string,
  SRead,
  SWrite = Record<never, never>,
  SWriteKeys extends string = never,
>(name: string): Step<ReqRead, ReqWrite, ReqKeys, ResRead, ResWrite, ResKeys, SRead, SWrite, SWriteKeys> =>
  new StepHandle(name);

export const createTailHandle = <
  ReqRead,
  ReqKeys extends string,
  ResWrite,
  ResKeys extends string,
  SRead,
  SWrite = Record<never, never>,
  SWriteKeys extends string = never,
>(name: string): Tail<ReqRead, ReqKeys, ResWrite, ResKeys, SRead, SWrite, SWriteKeys> =>
  new TailHandle(name);

export const createPipelineHandle = <Req, Res, S>(name: string): Pipeline<Req, Res, S> =>
  new PipelineHandle(name);

export const createCompiledPipelineHandle = <Req, Res, S>(name: string): CompiledPipeline<Req, Res, S> =>
  new CompiledPipelineHandle(name);

export interface DynamicTargetMarker<Edge> {
  readonly [DYNAMIC_TARGET_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicTargetMarker<Edge> => ({
  [DYNAMIC_TARGET_BRAND]: true,
  edge,
});
