import type { Logger } from '@guiiai/logg';

import type { Entry } from './compose.ts';
import {
  parseIntoRequestSide,
  parseKeyMap,
  parseSide,
  parseThrough,
} from './declarations.ts';
import type {
  CheckedKeyMap,
  CheckedSpaceFreeKeyMap,
  ContinuationResult,
  EdgeHandoff,
  EmptyKeyMap,
  FactShapeFromMap,
  KeyMap,
  Keys,
  OptionalValuesOfMap,
  OwnEdgeHandoff,
  OwnFactShapeFromMap,
  OwnOptionalValuesOfMap,
  OwnRequiredValuesOfMap,
  OwnValuesOfMap,
  ParsedIntoEdge,
  ParsedThrough,
  RawIntoRequestSide,
  RawSide,
  RawThrough,
  RequiredKeysOfMap,
  RequiredValuesOfMap,
  SideConsumes,
  SideNeeds,
  SideProvides,
  ThroughRequest,
  ThroughResponse,
  ValuesOfMap,
} from './declarations.ts';
import { isObject, plainRecordEntries } from './facts.ts';
import { isFactSpace } from './space.ts';
import type { FactSpaceRef } from './space.ts';
import type { Deferred, Facts, Handle, ManagedStream, Read, Result } from './values.ts';

export type Next<Down, Up> = <Actual extends Down>(facts: Actual) => Promise<Up>;

export interface AbortHandle {
  discard(): void;
}

export interface RunCallOptions<S> {
  readonly services: S;
}

export interface WorkerScope<S = object> {
  readonly log: Logger;
  readonly services: Readonly<S>;
}

export interface HostScope {
  readonly signal: AbortSignal;
  readonly read: Read;
  readonly discard: (target: Handle | Promise<unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => AbortHandle;
  readonly run: <I, O, RS extends object>(
    entry: Entry<I, O, RS>,
    facts: NoInfer<I>,
    options: RunCallOptions<NoInfer<RS>>,
  ) => Promise<O>;
}

export interface RootHostScope extends HostScope {
  close(): void;
}

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (work: Promise<unknown>) => void;
}

export interface ProducerScope<S = object> extends HostScope, WorkerScope<S> {
  readonly detach: (worker: (scope: WorkerScope<S>) => Promise<unknown>) => void;
  createStream<T, E = never>(
    factory: (producer: this) => AsyncGenerator<Result<T, E>, void, unknown>,
  ): ManagedStream<T, E>;
  wrapStream<T, E, U, F = never>(
    inner: ManagedStream<T, E>,
    factory: (inner: ManagedStream<T, E>, producer: this) => AsyncGenerator<Result<U, F>, void, unknown>,
  ): ManagedStream<U, F>;
  createDeferred<T>(
    factory: (producer: this) => Promise<T>,
  ): Deferred<T>;
  wrapDeferred<T, U>(
    inner: Deferred<T>,
    factory: (inner: Deferred<T>, producer: this) => Promise<U>,
  ): Deferred<U>;
}

interface ThroughStageScope<S, NextFn> extends ProducerScope<S> {
  readonly next: NextFn;
}

interface IntoStageScope<S, IntoMap> extends ProducerScope<S> {
  readonly into: IntoMap;
}

export type StageScope<S = object, NextFn = never, IntoMap = never> =
  [NextFn] extends [never]
    ? [IntoMap] extends [never]
        ? ProducerScope<S>
        : IntoStageScope<S, IntoMap>
    : [IntoMap] extends [never]
        ? ThroughStageScope<S, NextFn>
        : never;

interface RequestNeedsDecl<M extends KeyMap = KeyMap> {
  readonly needs?: M;
}

interface EmptyRequestNeeds {
  readonly needs?: EmptyKeyMap;
}

interface ReturnDecl<M extends KeyMap = KeyMap> {
  readonly provides?: M;
}

type RequestNeedsOf<N> = N extends { readonly needs: infer M extends KeyMap } ? M : EmptyKeyMap;
type ReturnProvidesOf<R> = R extends { readonly provides: infer M extends KeyMap } ? M : EmptyKeyMap;

export type RawIntoEdge =
  | { readonly target?: FactSpaceRef<any, any, any>; readonly request: RawIntoRequestSide; readonly response?: RawSide }
  | { readonly target?: FactSpaceRef<any, any, any>; readonly request?: RawIntoRequestSide; readonly response: RawSide }
  | { readonly target: FactSpaceRef<any, any, any>; readonly request?: RawIntoRequestSide; readonly response?: RawSide };

type IntoEdgeRequest<E> = E extends { readonly request: infer S extends RawIntoRequestSide } ? S : EmptyKeyMap;
type IntoEdgeResponse<E> = E extends { readonly response: infer S extends RawSide } ? S : EmptyKeyMap;

type RawIntoDecl = RawIntoEdge | Readonly<Record<string, RawIntoEdge>>;

type CheckedRequestNeeds<Rq, N> = N extends RequestNeedsDecl
  ? { readonly needs?: CheckedKeyMap<Rq, RequestNeedsOf<N>> }
    & { readonly [K in Exclude<keyof N, 'needs'>]: never }
  : unknown;

type CheckedSpaceFreeRequestNeeds<N> = N extends RequestNeedsDecl
  ? { readonly needs?: CheckedSpaceFreeKeyMap<RequestNeedsOf<N>> }
    & { readonly [K in Exclude<keyof N, 'needs'>]: never }
  : unknown;

type CheckedReturn<Rs, R> = R extends ReturnDecl
  ? { readonly provides?: CheckedKeyMap<Rs, ReturnProvidesOf<R>> }
    & { readonly [K in Exclude<keyof R, 'provides'>]: never }
  : unknown;

type CheckedSpaceFreeReturn<R> = R extends ReturnDecl
  ? { readonly provides?: CheckedSpaceFreeKeyMap<ReturnProvidesOf<R>> }
    & { readonly [K in Exclude<keyof R, 'provides'>]: never }
  : unknown;

type CheckedSide<Space, S> = S extends RawSide
  ? {
    readonly needs?: CheckedKeyMap<Space, SideNeeds<S>>;
    readonly provides?: CheckedKeyMap<Space, SideProvides<S>>;
    readonly consumes?: readonly (Exclude<keyof Space & string, keyof SideProvides<S> & string>)[];
  } & {
    readonly [K in Exclude<keyof S, 'needs' | 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedSpaceFreeConsumes<S> = S extends { readonly consumes: infer C extends readonly string[] }
  ? { readonly [I in keyof C]: C[I] extends keyof SideProvides<S> & string ? never : string }
  : readonly string[];

type CheckedSpaceFreeSide<S> = S extends RawSide
  ? {
    readonly needs?: CheckedSpaceFreeKeyMap<SideNeeds<S>>;
    readonly provides?: CheckedSpaceFreeKeyMap<SideProvides<S>>;
    readonly consumes?: CheckedSpaceFreeConsumes<S>;
  } & {
    readonly [K in Exclude<keyof S, 'needs' | 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedThrough<Rq, Rs, D> = D extends RawThrough
  ? {
    readonly request?: CheckedSide<Rq, ThroughRequest<D>>;
    readonly response?: CheckedSide<Rs, ThroughResponse<D>>;
  } & {
    readonly [K in Exclude<keyof D, 'request' | 'response'>]: never;
  }
  : unknown;

type CheckedSpaceFreeThrough<D> = D extends RawThrough
  ? {
    readonly request?: CheckedSpaceFreeSide<ThroughRequest<D>>;
    readonly response?: CheckedSpaceFreeSide<ThroughResponse<D>>;
  } & {
    readonly [K in Exclude<keyof D, 'request' | 'response'>]: never;
  }
  : unknown;

type EdgeTargetRq<DefaultRq, E> = E extends { readonly target: FactSpaceRef<infer TRq, any, any> } ? TRq : DefaultRq;
type EdgeTargetRs<DefaultRs, E> = E extends { readonly target: FactSpaceRef<any, infer TRs, any> } ? TRs : DefaultRs;
type HasExplicitTarget<E> = E extends { readonly target: FactSpaceRef<any, any, any> } ? true : false;

type CheckedIntoRequestSide<CallerRq, TargetRq, S> = S extends RawIntoRequestSide
  ? {
    readonly needs?: never;
    readonly provides?: CheckedKeyMap<TargetRq, SideProvides<S>>;
    readonly consumes?: readonly (Exclude<keyof CallerRq & string, keyof SideProvides<S> & string>)[];
  } & {
    readonly [K in Exclude<keyof S, 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedSpaceFreeIntoRequestSide<E, S> = S extends RawIntoRequestSide
  ? {
    readonly needs?: never;
    readonly provides?: E extends { readonly target: FactSpaceRef<infer TRq, any, any> }
      ? CheckedKeyMap<TRq, SideProvides<S>>
      : CheckedSpaceFreeKeyMap<SideProvides<S>>;
    readonly consumes?: CheckedSpaceFreeConsumes<S>;
  } & {
    readonly [K in Exclude<keyof S, 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedIntoResponseSide<CallerRs, TargetRs, S> = S extends RawSide
  ? {
    readonly needs?: CheckedKeyMap<TargetRs, SideNeeds<S>>;
    readonly provides?: CheckedKeyMap<CallerRs, SideProvides<S>>;
    readonly consumes?: readonly (Exclude<keyof TargetRs & string, keyof SideProvides<S> & string>)[];
  } & {
    readonly [K in Exclude<keyof S, 'needs' | 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedSpaceFreeIntoResponseSide<E, S> = S extends RawSide
  ? {
    readonly needs?: E extends { readonly target: FactSpaceRef<any, infer TRs, any> }
      ? CheckedKeyMap<TRs, SideNeeds<S>>
      : CheckedSpaceFreeKeyMap<SideNeeds<S>>;
    readonly provides?: CheckedSpaceFreeKeyMap<SideProvides<S>>;
    readonly consumes?: E extends { readonly target: FactSpaceRef<any, infer TRs, any> }
      ? readonly (Exclude<keyof TRs & string, keyof SideProvides<S> & string>)[]
      : CheckedSpaceFreeConsumes<S>;
  } & {
    readonly [K in Exclude<keyof S, 'needs' | 'provides' | 'consumes'>]: never;
  }
  : never;

type CheckedIntoEdge<Rq, Rs, E> = E extends RawIntoEdge
  ? {
    readonly target?: FactSpaceRef<any, any, any>;
    readonly request?: CheckedIntoRequestSide<Rq, EdgeTargetRq<Rq, E>, IntoEdgeRequest<E>>;
    readonly response?: CheckedIntoResponseSide<Rs, EdgeTargetRs<Rs, E>, IntoEdgeResponse<E>>;
  } & {
    readonly [K in Exclude<keyof E, 'target' | 'request' | 'response'>]: never;
  }
  : never;

type CheckedSpaceFreeIntoEdge<E> = E extends RawIntoEdge
  ? {
    readonly target?: FactSpaceRef<any, any, any>;
    readonly request?: CheckedSpaceFreeIntoRequestSide<E, IntoEdgeRequest<E>>;
    readonly response?: CheckedSpaceFreeIntoResponseSide<E, IntoEdgeResponse<E>>;
  } & {
    readonly [K in Exclude<keyof E, 'target' | 'request' | 'response'>]: never;
  }
  : never;

type CheckedIntoMap<Rq, Rs, D> = {
  readonly [K in keyof D]: CheckedIntoEdge<Rq, Rs, D[K]>;
};

type CheckedSpaceFreeIntoMap<D> = {
  readonly [K in keyof D]: CheckedSpaceFreeIntoEdge<D[K]>;
};

type ReturnFacts<Rs, R> = R extends ReturnDecl ? FactShapeFromMap<Rs, ReturnProvidesOf<R>> : never;
type SpaceFreeReturnFacts<R> = R extends ReturnDecl ? OwnFactShapeFromMap<ReturnProvidesOf<R>> : never;
type ReturnValues<Rs, R> = R extends ReturnDecl ? ValuesOfMap<Rs, ReturnProvidesOf<R>> : EmptyKeyMap;
type SpaceFreeReturnValues<R> = R extends ReturnDecl ? OwnValuesOfMap<ReturnProvidesOf<R>> : EmptyKeyMap;

type IntoCall<Rq, Rs, ReqNeeds, E extends RawIntoEdge> = Next<
  EdgeHandoff<
    Rq,
    EdgeTargetRq<Rq, E>,
    ReqNeeds,
    SideProvides<IntoEdgeRequest<E>>,
    SideConsumes<IntoEdgeRequest<E>>
  >,
  FactShapeFromMap<EdgeTargetRs<Rs, E>, SideNeeds<IntoEdgeResponse<E>>> & ContinuationResult
>;

type SpaceFreeIntoCall<ReqNeeds, E extends RawIntoEdge> = Next<
  OwnEdgeHandoff<
    ReqNeeds,
    SideProvides<IntoEdgeRequest<E>>,
    SideConsumes<IntoEdgeRequest<E>>
  >,
  OwnFactShapeFromMap<SideNeeds<IntoEdgeResponse<E>>> & ContinuationResult
>;

type IntoCalls<Rq, Rs, ReqNeeds, D extends Readonly<Record<string, RawIntoEdge>>> = {
  readonly [K in keyof D]: IntoCall<Rq, Rs, ReqNeeds, D[K]>;
};

type SpaceFreeIntoCalls<ReqNeeds, D extends Readonly<Record<string, RawIntoEdge>>> = {
  readonly [K in keyof D]: SpaceFreeIntoCall<ReqNeeds, D[K]>;
};

type IntoResponseHandoff<Rs, E extends RawIntoEdge> = EdgeHandoff<
  EdgeTargetRs<Rs, E>,
  Rs,
  SideNeeds<IntoEdgeResponse<E>>,
  SideProvides<IntoEdgeResponse<E>>,
  SideConsumes<IntoEdgeResponse<E>>
> & ContinuationResult;

type SpaceFreeIntoResponseHandoff<E extends RawIntoEdge> = OwnEdgeHandoff<
  SideNeeds<IntoEdgeResponse<E>>,
  SideProvides<IntoEdgeResponse<E>>,
  SideConsumes<IntoEdgeResponse<E>>
> & ContinuationResult;

export interface IntoEdgeUses {
  readonly requestProvides: Readonly<Record<string, unknown>>;
  readonly requestProvidesRequired: Readonly<Record<string, unknown>>;
  readonly requestProvidesOptional: Readonly<Record<string, unknown>>;
  readonly needs: unknown;
  readonly replaces: string;
}

export type IntoDeclarationUses =
  | { readonly kind: 'none' }
  | { readonly kind: 'homogeneous'; readonly edge: IntoEdgeUses }
  | { readonly kind: 'named'; readonly edges: Readonly<Record<string, IntoEdgeUses>> };

export interface StageUses {
  readonly kind: 'through' | 'into' | 'return';
  readonly requestNeeds: unknown;
  readonly requestProvides: unknown;
  readonly requestConsumes: string;
  readonly responseNeeds: unknown;
  readonly responseProvides: unknown;
  readonly responseConsumes: string;
  readonly into: IntoDeclarationUses;
}

type EdgeUsesOf<Rq, Rs, E extends RawIntoEdge> = {
  readonly requestProvides: ValuesOfMap<EdgeTargetRq<Rq, E>, SideProvides<IntoEdgeRequest<E>>>;
  readonly requestProvidesRequired: RequiredValuesOfMap<EdgeTargetRq<Rq, E>, SideProvides<IntoEdgeRequest<E>>>;
  readonly requestProvidesOptional: OptionalValuesOfMap<EdgeTargetRq<Rq, E>, SideProvides<IntoEdgeRequest<E>>>;
  readonly needs: FactShapeFromMap<EdgeTargetRs<Rs, E>, SideNeeds<IntoEdgeResponse<E>>>;
  readonly replaces: RequiredKeysOfMap<SideProvides<IntoEdgeResponse<E>>> | SideConsumes<IntoEdgeResponse<E>>;
};

type SpaceFreeEdgeUsesOf<E extends RawIntoEdge> = {
  readonly requestProvides: OwnValuesOfMap<SideProvides<IntoEdgeRequest<E>>>;
  readonly requestProvidesRequired: OwnRequiredValuesOfMap<SideProvides<IntoEdgeRequest<E>>>;
  readonly requestProvidesOptional: OwnOptionalValuesOfMap<SideProvides<IntoEdgeRequest<E>>>;
  readonly needs: OwnFactShapeFromMap<SideNeeds<IntoEdgeResponse<E>>>;
  readonly replaces: RequiredKeysOfMap<SideProvides<IntoEdgeResponse<E>>> | SideConsumes<IntoEdgeResponse<E>>;
};

type EdgeCallerRequestProvides<Rq, E extends RawIntoEdge> =
  HasExplicitTarget<E> extends true ? EmptyKeyMap : ValuesOfMap<Rq, SideProvides<IntoEdgeRequest<E>>>;
type EdgeCallerResponseNeeds<Rs, E extends RawIntoEdge> =
  HasExplicitTarget<E> extends true ? EmptyKeyMap : ValuesOfMap<Rs, SideNeeds<IntoEdgeResponse<E>>>;
type EdgeCallerResponseConsumes<E extends RawIntoEdge> =
  HasExplicitTarget<E> extends true ? never : SideConsumes<IntoEdgeResponse<E>>;

type SpaceFreeEdgeCallerRequestProvides<E extends RawIntoEdge> =
  HasExplicitTarget<E> extends true ? EmptyKeyMap : OwnValuesOfMap<SideProvides<IntoEdgeRequest<E>>>;
type SpaceFreeEdgeCallerResponseNeeds<E extends RawIntoEdge> =
  HasExplicitTarget<E> extends true ? EmptyKeyMap : OwnValuesOfMap<SideNeeds<IntoEdgeResponse<E>>>;

type UnionToIntersection<U> = (U extends unknown ? (value: U) => void : never) extends (value: infer I) => void ? I : never;

type ThroughStageUses<Rq, Rs, D extends RawThrough, R> = {
  readonly kind: 'through';
  readonly requestNeeds: ValuesOfMap<Rq, SideNeeds<ThroughRequest<D>>>;
  readonly requestProvides: ValuesOfMap<Rq, SideProvides<ThroughRequest<D>>>;
  readonly requestConsumes: SideConsumes<ThroughRequest<D>>;
  readonly responseNeeds: ValuesOfMap<Rs, SideNeeds<ThroughResponse<D>>>;
  readonly responseProvides: ValuesOfMap<Rs, SideProvides<ThroughResponse<D>>> & ReturnValues<Rs, R>;
  readonly responseConsumes: SideConsumes<ThroughResponse<D>>;
  readonly into: { readonly kind: 'none' };
};

type SpaceFreeThroughStageUses<D extends RawThrough, R> = {
  readonly kind: 'through';
  readonly requestNeeds: OwnValuesOfMap<SideNeeds<ThroughRequest<D>>>;
  readonly requestProvides: OwnValuesOfMap<SideProvides<ThroughRequest<D>>>;
  readonly requestConsumes: SideConsumes<ThroughRequest<D>>;
  readonly responseNeeds: OwnValuesOfMap<SideNeeds<ThroughResponse<D>>>;
  readonly responseProvides: OwnValuesOfMap<SideProvides<ThroughResponse<D>>> & SpaceFreeReturnValues<R>;
  readonly responseConsumes: SideConsumes<ThroughResponse<D>>;
  readonly into: { readonly kind: 'none' };
};

type HomogeneousIntoStageUses<Rq, Rs, N extends RequestNeedsDecl, E extends RawIntoEdge, R> = {
  readonly kind: 'into';
  readonly requestNeeds: ValuesOfMap<Rq, RequestNeedsOf<N>>;
  readonly requestProvides: EdgeCallerRequestProvides<Rq, E>;
  readonly requestConsumes: SideConsumes<IntoEdgeRequest<E>>;
  readonly responseNeeds: EdgeCallerResponseNeeds<Rs, E>;
  readonly responseProvides: ValuesOfMap<Rs, SideProvides<IntoEdgeResponse<E>>> & ReturnValues<Rs, R>;
  readonly responseConsumes: EdgeCallerResponseConsumes<E>;
  readonly into: { readonly kind: 'homogeneous'; readonly edge: EdgeUsesOf<Rq, Rs, E> };
};

type SpaceFreeHomogeneousIntoStageUses<N extends RequestNeedsDecl, E extends RawIntoEdge, R> = {
  readonly kind: 'into';
  readonly requestNeeds: OwnValuesOfMap<RequestNeedsOf<N>>;
  readonly requestProvides: SpaceFreeEdgeCallerRequestProvides<E>;
  readonly requestConsumes: SideConsumes<IntoEdgeRequest<E>>;
  readonly responseNeeds: SpaceFreeEdgeCallerResponseNeeds<E>;
  readonly responseProvides: OwnValuesOfMap<SideProvides<IntoEdgeResponse<E>>> & SpaceFreeReturnValues<R>;
  readonly responseConsumes: EdgeCallerResponseConsumes<E>;
  readonly into: { readonly kind: 'homogeneous'; readonly edge: SpaceFreeEdgeUsesOf<E> };
};

type NamedIntoStageUses<Rq, Rs, N extends RequestNeedsDecl, D extends Readonly<Record<string, RawIntoEdge>>, R> = {
  readonly kind: 'into';
  readonly requestNeeds: ValuesOfMap<Rq, RequestNeedsOf<N>>;
  readonly requestProvides: UnionToIntersection<{ [K in keyof D]: EdgeCallerRequestProvides<Rq, D[K]> }[keyof D]>;
  readonly requestConsumes: { [K in keyof D]: SideConsumes<IntoEdgeRequest<D[K]>> }[keyof D];
  readonly responseNeeds: UnionToIntersection<{ [K in keyof D]: EdgeCallerResponseNeeds<Rs, D[K]> }[keyof D]>;
  readonly responseProvides: UnionToIntersection<{ [K in keyof D]: ValuesOfMap<Rs, SideProvides<IntoEdgeResponse<D[K]>>> }[keyof D]> & ReturnValues<Rs, R>;
  readonly responseConsumes: { [K in keyof D]: EdgeCallerResponseConsumes<D[K]> }[keyof D];
  readonly into: {
    readonly kind: 'named';
    readonly edges: { readonly [K in keyof D]: EdgeUsesOf<Rq, Rs, D[K]> };
  };
};

type SpaceFreeNamedIntoStageUses<N extends RequestNeedsDecl, D extends Readonly<Record<string, RawIntoEdge>>, R> = {
  readonly kind: 'into';
  readonly requestNeeds: OwnValuesOfMap<RequestNeedsOf<N>>;
  readonly requestProvides: UnionToIntersection<{ [K in keyof D]: SpaceFreeEdgeCallerRequestProvides<D[K]> }[keyof D]>;
  readonly requestConsumes: { [K in keyof D]: SideConsumes<IntoEdgeRequest<D[K]>> }[keyof D];
  readonly responseNeeds: UnionToIntersection<{ [K in keyof D]: SpaceFreeEdgeCallerResponseNeeds<D[K]> }[keyof D]>;
  readonly responseProvides: UnionToIntersection<{ [K in keyof D]: OwnValuesOfMap<SideProvides<IntoEdgeResponse<D[K]>>> }[keyof D]> & SpaceFreeReturnValues<R>;
  readonly responseConsumes: { [K in keyof D]: EdgeCallerResponseConsumes<D[K]> }[keyof D];
  readonly into: {
    readonly kind: 'named';
    readonly edges: { readonly [K in keyof D]: SpaceFreeEdgeUsesOf<D[K]> };
  };
};

type ReturnOnlyStageUses<Rq, Rs, N extends RequestNeedsDecl, R extends ReturnDecl> = {
  readonly kind: 'return';
  readonly requestNeeds: ValuesOfMap<Rq, RequestNeedsOf<N>>;
  readonly requestProvides: EmptyKeyMap;
  readonly requestConsumes: never;
  readonly responseNeeds: EmptyKeyMap;
  readonly responseProvides: ReturnValues<Rs, R>;
  readonly responseConsumes: never;
  readonly into: { readonly kind: 'none' };
};

type SpaceFreeReturnOnlyStageUses<N extends RequestNeedsDecl, R extends ReturnDecl> = {
  readonly kind: 'return';
  readonly requestNeeds: OwnValuesOfMap<RequestNeedsOf<N>>;
  readonly requestProvides: EmptyKeyMap;
  readonly requestConsumes: never;
  readonly responseNeeds: EmptyKeyMap;
  readonly responseProvides: SpaceFreeReturnValues<R>;
  readonly responseConsumes: never;
  readonly into: { readonly kind: 'none' };
};

declare const stageType: unique symbol;

export interface Stage<in S, out Used extends StageUses = StageUses> {
  readonly name: string;
  readonly [stageType]: { readonly services: (services: S) => void; readonly used: Used };
}

export interface DefineStage<Rq, Rs, S> {
  <const R extends ReturnDecl, const N extends RequestNeedsDecl = EmptyRequestNeeds>(options: {
    readonly name: string;
    readonly request?: N & CheckedRequestNeeds<Rq, NoInfer<N>>;
    readonly through?: never;
    readonly into?: never;
    readonly return: R & CheckedReturn<Rs, NoInfer<R>>;
    readonly execute: (
      facts: FactShapeFromMap<Rq, RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S>,
    ) => Promise<FactShapeFromMap<Rs, ReturnProvidesOf<NoInfer<R>>>>;
  }): Stage<S, ReturnOnlyStageUses<Rq, Rs, N, R>>;

  <const E extends RawIntoEdge, const N extends RequestNeedsDecl = EmptyRequestNeeds, const R extends ReturnDecl | undefined = undefined>(options: {
    readonly name: string;
    readonly request?: N & CheckedRequestNeeds<Rq, NoInfer<N>>;
    readonly into: E & CheckedIntoEdge<Rq, Rs, NoInfer<E>>;
    readonly through?: never;
    readonly return?: R & CheckedReturn<Rs, NoInfer<R>>;
    readonly execute: (
      facts: FactShapeFromMap<Rq, RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S, never, Readonly<Record<string, IntoCall<Rq, Rs, RequestNeedsOf<NoInfer<N>>, NoInfer<E>>>>>,
    ) => Promise<IntoResponseHandoff<Rs, NoInfer<E>> | ReturnFacts<Rs, NoInfer<R>>>;
  }): Stage<S, HomogeneousIntoStageUses<Rq, Rs, N, E, R>>;

  <
    const D extends Readonly<Record<string, RawIntoEdge>>,
    const N extends RequestNeedsDecl = EmptyRequestNeeds,
    const R extends ReturnDecl | undefined = undefined,
  >(options: {
    readonly name: string;
    readonly request?: N & CheckedRequestNeeds<Rq, NoInfer<N>>;
    readonly into: D & CheckedIntoMap<Rq, Rs, NoInfer<D>>;
    readonly through?: never;
    readonly return?: R & CheckedReturn<Rs, NoInfer<R>>;
    readonly execute: (
      facts: FactShapeFromMap<Rq, RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S, never, IntoCalls<Rq, Rs, RequestNeedsOf<NoInfer<N>>, NoInfer<D>>>,
    ) => Promise<{ [K in keyof NoInfer<D>]: IntoResponseHandoff<Rs, NoInfer<D>[K]> }[keyof NoInfer<D>] | ReturnFacts<Rs, NoInfer<R>>>;
  }): Stage<S, NamedIntoStageUses<Rq, Rs, N, D, R>>;

  <const D extends RawThrough, const R extends ReturnDecl | undefined = undefined>(options: {
    readonly name: string;
    readonly through: D & CheckedThrough<Rq, Rs, NoInfer<D>>;
    readonly request?: never;
    readonly into?: never;
    readonly return?: R & CheckedReturn<Rs, NoInfer<R>>;
    readonly execute: (
      facts: FactShapeFromMap<Rq, SideNeeds<ThroughRequest<NoInfer<D>>>>,
      scope: StageScope<
        S,
        Next<
          EdgeHandoff<
            Rq,
            Rq,
            SideNeeds<ThroughRequest<NoInfer<D>>>,
            SideProvides<ThroughRequest<NoInfer<D>>>,
            SideConsumes<ThroughRequest<NoInfer<D>>>
          >,
          FactShapeFromMap<Rs, SideNeeds<ThroughResponse<NoInfer<D>>>> & ContinuationResult
        >
      >,
    ) => Promise<
      | (EdgeHandoff<
        Rs,
        Rs,
        SideNeeds<ThroughResponse<NoInfer<D>>>,
        SideProvides<ThroughResponse<NoInfer<D>>>,
        SideConsumes<ThroughResponse<NoInfer<D>>>
      > & ContinuationResult)
      | ReturnFacts<Rs, NoInfer<R>>
    >;
  }): Stage<S, ThroughStageUses<Rq, Rs, D, R>>;
}

export interface DefineSpaceFreeStage<S> {
  <const R extends ReturnDecl, const N extends RequestNeedsDecl = EmptyRequestNeeds>(options: {
    readonly name: string;
    readonly request?: N & CheckedSpaceFreeRequestNeeds<NoInfer<N>>;
    readonly through?: never;
    readonly into?: never;
    readonly return: R & CheckedSpaceFreeReturn<NoInfer<R>>;
    readonly execute: (
      facts: OwnFactShapeFromMap<RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S>,
    ) => Promise<OwnFactShapeFromMap<ReturnProvidesOf<NoInfer<R>>>>;
  }): Stage<S, SpaceFreeReturnOnlyStageUses<N, R>>;

  <const E extends RawIntoEdge, const N extends RequestNeedsDecl = EmptyRequestNeeds, const R extends ReturnDecl | undefined = undefined>(options: {
    readonly name: string;
    readonly request?: N & CheckedSpaceFreeRequestNeeds<NoInfer<N>>;
    readonly into: E & CheckedSpaceFreeIntoEdge<NoInfer<E>>;
    readonly through?: never;
    readonly return?: R & CheckedSpaceFreeReturn<NoInfer<R>>;
    readonly execute: (
      facts: OwnFactShapeFromMap<RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S, never, Readonly<Record<string, SpaceFreeIntoCall<RequestNeedsOf<NoInfer<N>>, NoInfer<E>>>>>,
    ) => Promise<SpaceFreeIntoResponseHandoff<NoInfer<E>> | SpaceFreeReturnFacts<NoInfer<R>>>;
  }): Stage<S, SpaceFreeHomogeneousIntoStageUses<N, E, R>>;

  <
    const D extends Readonly<Record<string, RawIntoEdge>>,
    const N extends RequestNeedsDecl = EmptyRequestNeeds,
    const R extends ReturnDecl | undefined = undefined,
  >(options: {
    readonly name: string;
    readonly request?: N & CheckedSpaceFreeRequestNeeds<NoInfer<N>>;
    readonly into: D & CheckedSpaceFreeIntoMap<NoInfer<D>>;
    readonly through?: never;
    readonly return?: R & CheckedSpaceFreeReturn<NoInfer<R>>;
    readonly execute: (
      facts: OwnFactShapeFromMap<RequestNeedsOf<NoInfer<N>>>,
      scope: StageScope<S, never, SpaceFreeIntoCalls<RequestNeedsOf<NoInfer<N>>, NoInfer<D>>>,
    ) => Promise<{ [K in keyof NoInfer<D>]: SpaceFreeIntoResponseHandoff<NoInfer<D>[K]> }[keyof NoInfer<D>] | SpaceFreeReturnFacts<NoInfer<R>>>;
  }): Stage<S, SpaceFreeNamedIntoStageUses<N, D, R>>;

  <const D extends RawThrough, const R extends ReturnDecl | undefined = undefined>(options: {
    readonly name: string;
    readonly through: D & CheckedSpaceFreeThrough<NoInfer<D>>;
    readonly request?: never;
    readonly into?: never;
    readonly return?: R & CheckedSpaceFreeReturn<NoInfer<R>>;
    readonly execute: (
      facts: OwnFactShapeFromMap<SideNeeds<ThroughRequest<NoInfer<D>>>>,
      scope: StageScope<
        S,
        Next<
          OwnEdgeHandoff<
            SideNeeds<ThroughRequest<NoInfer<D>>>,
            SideProvides<ThroughRequest<NoInfer<D>>>,
            SideConsumes<ThroughRequest<NoInfer<D>>>
          >,
          OwnFactShapeFromMap<SideNeeds<ThroughResponse<NoInfer<D>>>> & ContinuationResult
        >
      >,
    ) => Promise<
      | (OwnEdgeHandoff<
        SideNeeds<ThroughResponse<NoInfer<D>>>,
        SideProvides<ThroughResponse<NoInfer<D>>>,
        SideConsumes<ThroughResponse<NoInfer<D>>>
      > & ContinuationResult)
      | SpaceFreeReturnFacts<NoInfer<R>>
    >;
  }): Stage<S, SpaceFreeThroughStageUses<D, R>>;
}

export interface SpaceFreeDefineStage extends DefineSpaceFreeStage<object> {
  <S extends object = object>(): DefineSpaceFreeStage<S>;
}

export type ParsedInto =
  | { readonly kind: 'named'; readonly edges: ReadonlyMap<string, ParsedIntoEdge> }
  | { readonly kind: 'homogeneous'; readonly edge: ParsedIntoEdge };

export interface StageDefinition {
  readonly name: string;
  readonly requestNeeds: Keys;
  readonly through?: ParsedThrough;
  readonly into?: ParsedInto;
  readonly answer?: Keys;
  readonly execute: (facts: Facts, scope: never) => Promise<Facts>;
}

const definitions = new WeakMap<object, StageDefinition>();

export const definitionOf = (stage: Stage<never>): StageDefinition => {
  const definition = isObject(stage) ? definitions.get(stage) : undefined;
  if (!definition) {
    const label = isObject(stage) && typeof (stage as { name?: unknown }).name === 'string'
      ? ` "${(stage as { name: string }).name}"`
      : '';
    throw new TypeError(`Expected a defined stage${label}`);
  }
  return definition;
};

interface StageOptions {
  readonly name: string;
  readonly request?: RequestNeedsDecl;
  readonly through?: RawThrough;
  readonly into?: RawIntoDecl;
  readonly return?: ReturnDecl;
  readonly execute: StageDefinition['execute'];
}

const ALLOWED_INTO_EDGE_KEYS = new Set(['request', 'response', 'target']);
// Include 'needs' strictly for disambiguating a malformed homogeneous edge from
// a named target map so `parseIntoRequestSide` reports the dedicated error.
const ALLOWED_SIDE_DISAMBIGUATOR_KEYS = new Set(['needs', 'provides', 'consumes']);

const isPlainWithAllowedKeys = (value: unknown, allowed: ReadonlySet<string>): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return false;
    if (!allowed.has(key)) return false;
  }
  return true;
};

const isSingleIntoEdgeEntries = (entries: readonly [string, unknown][]): boolean => {
  if (entries.length === 0) return false;
  for (const [key] of entries) {
    if (!ALLOWED_INTO_EDGE_KEYS.has(key)) return false;
  }
  for (const [key, value] of entries) {
    if (key === 'target') {
      if (!isFactSpace(value)) return false;
    } else if (key === 'request' || key === 'response') {
      if (value !== undefined && !isPlainWithAllowedKeys(value, ALLOWED_SIDE_DISAMBIGUATOR_KEYS)) return false;
    }
  }
  return true;
};

const parseIntoEdge = (value: unknown, where: string): ParsedIntoEdge => {
  const entries = plainRecordEntries(value, where, 'into edge declaration');
  if (entries.length === 0) {
    throw new TypeError(`${where} must declare at least one of request, response, or target`);
  }
  let rawRequest: unknown = undefined;
  let rawResponse: unknown = undefined;
  let hasTarget = false;
  let rawTarget: unknown = undefined;
  for (const [key, entryValue] of entries) {
    if (key === 'request') rawRequest = entryValue;
    else if (key === 'response') rawResponse = entryValue;
    else if (key === 'target') {
      hasTarget = true;
      rawTarget = entryValue;
    } else {
      throw new TypeError(`${where} has unknown key "${key}"`);
    }
  }
  if (hasTarget && !isFactSpace(rawTarget)) {
    throw new TypeError(`${where} target must be a FactSpace created by defineFacts`);
  }
  return {
    request: parseIntoRequestSide(rawRequest as RawIntoRequestSide | undefined, `${where} request`),
    response: parseSide(rawResponse as RawSide | undefined, `${where} response`),
  };
};

const parseInto = (into: StageOptions['into'], name: string): ParsedInto | undefined => {
  if (into === undefined) return undefined;
  const entries = plainRecordEntries(into, `Stage "${name}" into`, 'into declaration');
  if (entries.length === 0) {
    throw new TypeError(`Stage "${name}" has an empty into declaration`);
  }
  if (isSingleIntoEdgeEntries(entries)) {
    return { kind: 'homogeneous', edge: parseIntoEdge(into, `${name} into`) };
  }
  const edges = new Map<string, ParsedIntoEdge>();
  for (const [target, value] of entries) {
    if (!target) throw new TypeError(`Stage "${name}" into contains an empty target name`);
    edges.set(target, parseIntoEdge(value, `${name} into "${target}"`));
  }
  return { kind: 'named', edges };
};

const parseRequestNeeds = (request: RequestNeedsDecl | undefined, name: string): Keys => {
  if (request === undefined) return new Map();
  let rawNeeds: unknown = undefined;
  for (const [key, value] of plainRecordEntries(request, `${name} request`, 'request declaration')) {
    if (key === 'needs') rawNeeds = value;
    else throw new TypeError(`${name} request has unknown key "${key}"`);
  }
  return rawNeeds === undefined ? new Map() : parseKeyMap(rawNeeds as KeyMap, `${name} request needs`);
};

const parseReturnDecl = (ret: ReturnDecl | undefined, name: string): Keys | undefined => {
  if (ret === undefined) return undefined;
  let rawProvides: unknown = undefined;
  for (const [key, value] of plainRecordEntries(ret, `${name} return`, 'return declaration')) {
    if (key === 'provides') rawProvides = value;
    else throw new TypeError(`${name} return has unknown key "${key}"`);
  }
  return rawProvides === undefined ? new Map() : parseKeyMap(rawProvides as KeyMap, `${name} return provides`);
};

const defineStageImpl = (options: StageOptions): Stage<never, never> => {
  const { name, execute } = options;
  if (typeof name !== 'string' || !name) throw new TypeError('Stage name must be a non-empty string');
  if (typeof execute !== 'function') throw new TypeError(`Stage "${name}" requires an execute function`);
  const through = options.through !== undefined ? parseThrough(options.through, name) : undefined;
  const into = parseInto(options.into, name);
  const answer = parseReturnDecl(options.return, name);
  if ((!through && !into && !answer) || (through && into)) {
    throw new TypeError(`Stage "${name}" has an invalid continuation or return declaration`);
  }
  if (through && options.request !== undefined) {
    throw new TypeError(`Stage "${name}" must not declare top-level request alongside through`);
  }
  const requestNeeds = through ? through.request.needs : parseRequestNeeds(options.request, name);
  const stage = Object.freeze({ name }) as Stage<never, never>;
  definitions.set(stage, {
    name,
    execute,
    requestNeeds,
    ...(through && { through }),
    ...(into && { into }),
    ...(answer && { answer }),
  });
  return stage;
};

export const defineStageFor = <Rq, Rs, S>(): DefineStage<Rq, Rs, S> =>
  defineStageImpl as unknown as DefineStage<Rq, Rs, S>;

export const defineStage = ((options?: StageOptions) => {
  if (options === undefined) return defineStageImpl;
  return defineStageImpl(options);
}) as unknown as SpaceFreeDefineStage;

type TransformSide<I, O> = (facts: I) => O | Promise<O>;
type TransformSides<Rq, Down, Up, Rs> = (
  [Rq] extends [Down] ? { readonly request?: TransformSide<Rq, Down> } : { readonly request: TransformSide<Rq, Down> }
) & (
  [Up] extends [Rs] ? { readonly response?: TransformSide<Up, Rs> } : { readonly response: TransformSide<Up, Rs> }
);

export const transform = <Rq, Down, Up, Rs, S>(
  open: (scope: ProducerScope<S>) => TransformSides<Rq, Down, Up, Rs>,
): ((facts: Rq, scope: StageScope<S, Next<Down, Up>>) => Promise<Rs>) => async (facts, scope) => {
  const { request, response } = open(scope);
  const back = await scope.next(request ? await request(facts) : facts as Rq & Down);
  return response ? await response(back) : back as Up & Rs;
};
