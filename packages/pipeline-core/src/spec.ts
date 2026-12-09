// `needs` / `provides` / `consumes` are declaration-only contracts validated at
// compile time and in assertions mode; the runtime never strips, synthesizes,
// or mutates stage keys on a stage's behalf (only branch calls shallow-project
// onto `targetPipeline.request`). Request and response are separate namespaces:
// downstream request edits never flow back to upstream callers on return.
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

// Compile-time phantom brands preserving open-set pass-through carriers across
// step and branch handoffs; never read or attached at runtime.
declare const REQUEST_PASSTHROUGH: unique symbol;
declare const RESPONSE_PASSTHROUGH: unique symbol;

export type PassthroughRequest<T> = Simplify<T & { readonly [REQUEST_PASSTHROUGH]: true }>;
export type PassthroughResponse<T> = Simplify<T & { readonly [RESPONSE_PASSTHROUGH]: true }>;

declare const STEP_BRAND: unique symbol;
declare const TAIL_BRAND: unique symbol;
declare const PIPELINE_BRAND: unique symbol;
declare const COMPILED_PIPELINE_BRAND: unique symbol;

export const DYNAMIC_TARGET_BRAND: unique symbol = Symbol('dynamicTarget');

// `Pipeline` is contravariant in `Req` and `S` and covariant in `Res` so
// narrower business spaces compose directly via ordinary TypeScript structural
// typing without runtime space hierarchies (`Space.extend`) or extra key params.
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

export interface Step<in Req, in Res, in S> {
  readonly name: string;
  readonly [STEP_BRAND]: (req: Req, res: Res, services: S) => void;
}

export interface Tail<in Req, in Res, in S> {
  readonly name: string;
  readonly [TAIL_BRAND]: (req: Req, res: Res, services: S) => void;
}

export interface DynamicTargetMarker<Edge> {
  readonly [DYNAMIC_TARGET_BRAND]: true;
  readonly edge: Edge;
}

export const dynamic = <const Edge>(edge: Edge): DynamicTargetMarker<Edge> => ({
  [DYNAMIC_TARGET_BRAND]: true,
  edge,
});
