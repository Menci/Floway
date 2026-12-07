import {
  branchInternals,
  getInternal,
  knownSpaces,
  normalizeBranchEdge,
  normalizeResponseEdge,
  normalizeSpec,
  normalizeStepRequest,
  pipelineInternals,
  stepInternals,
  tailInternals,
} from './ir.ts';
import type {
  BranchEdgesInternal,
  BranchInternal,
  NormalizedBranchEdge,
  PipelineInternal,
  RawTargetRef,
  StepInternal,
  TailInternal,
} from './ir.ts';
import type { StageScope } from '../scope.ts';
import { DYNAMIC_TARGET_BRAND } from '../spec.ts';
import type {
  BranchEdgeMeta,
  ConsumesKey,
  DynamicTargetMarker,
  EmptyRecord,
  ExactKeySpec,
  Handoff,
  KeySpec,
  MergeSpace,
  OptionalSpecKeys,
  PassthroughRequest,
  PassthroughResponse,
  PickSpec,
  Pipeline,
  PipelineTarget,
  RequiredSpecKeys,
  Simplify,
  Step,
  Tail,
} from '../spec.ts';

declare const SPACE_BRAND: unique symbol;
declare const SAME_SPACE_TARGET_BRAND: unique symbol;

type KnownKeys<T> = { [K in keyof T]: string extends K ? never : number extends K ? never : K }[keyof T];
type UnionToIntersection<U> = (U extends any ? (value: U) => void : never) extends (value: infer I) => void ? I : never;
type SameSpaceTarget = { readonly [SAME_SPACE_TARGET_BRAND]: true };

type AnySpaceBrand = {
  readonly [SPACE_BRAND]: { readonly request: unknown; readonly response: unknown; readonly services: unknown };
};

type ResolveSpace<T, Default> = T extends SameSpaceTarget ? Default : T;
type EdgeTarget<Edge, Dir extends 'request' | 'response', Fallback> =
  Edge extends { readonly space: { readonly [SPACE_BRAND]: Record<Dir, infer T> } } ? T : Fallback;
type EdgeSpec<Edge, Dir extends 'request' | 'response', Field extends 'needs' | 'provides'> =
  Edge extends Record<Dir, Record<Field, infer S>> ? S : EmptyRecord;
type EdgeConsumes<Edge, Dir extends 'request' | 'response'> =
  Edge extends Record<Dir, { readonly consumes: infer C extends readonly string[] }> ? C : readonly [];
type AsKeySpec<T, Spec> = Spec extends KeySpec<T> ? Spec : EmptyRecord;
type IsSameSpaceEdge<Edge> = Edge extends { readonly space: AnySpaceBrand } ? false : true;

type ValidatedBranchEdge<CallerReq, CallerRes, Edge> = {
  readonly space?: AnySpaceBrand;
  readonly request?: {
    readonly needs?: never;
    readonly provides?: ExactKeySpec<EdgeTarget<Edge, 'request', CallerReq>, EdgeSpec<Edge, 'request', 'provides'>>;
    readonly consumes?: ConsumesKey<CallerReq>;
  };
  readonly response?: {
    readonly needs?: ExactKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>;
    readonly provides?: ExactKeySpec<CallerRes, EdgeSpec<Edge, 'response', 'provides'>>;
    readonly consumes?: ConsumesKey<EdgeTarget<Edge, 'response', CallerRes>>;
  };
};

type ValidatedBranchEdges<CallerReq, CallerRes, Edges> = {
  readonly [K in keyof Edges]: ValidatedBranchEdge<CallerReq, CallerRes, Edges[K]>;
};

type EdgeCallFn<CallerReq, CallerRes, ReqNeeds extends KeySpec<CallerReq>, Edge> = (
  req: PassthroughRequest<Handoff<
    CallerReq,
    ReqNeeds,
    EdgeTarget<Edge, 'request', CallerReq>,
    AsKeySpec<EdgeTarget<Edge, 'request', CallerReq>, EdgeSpec<Edge, 'request', 'provides'>>,
    EdgeConsumes<Edge, 'request'>
  >>,
) => Promise<PassthroughResponse<PickSpec<
  EdgeTarget<Edge, 'response', CallerRes>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>
>>>;

type EdgeHandoffReturn<CallerRes, Edge> = Handoff<
  EdgeTarget<Edge, 'response', CallerRes>,
  AsKeySpec<EdgeTarget<Edge, 'response', CallerRes>, EdgeSpec<Edge, 'response', 'needs'>>,
  CallerRes,
  AsKeySpec<CallerRes, EdgeSpec<Edge, 'response', 'provides'>>,
  EdgeConsumes<Edge, 'response'>
>;

type EdgeTargetMetaOf<Edge> = BranchEdgeMeta<
  EdgeTarget<Edge, 'request', SameSpaceTarget>,
  EdgeTarget<Edge, 'response', SameSpaceTarget>,
  IsSameSpaceEdge<Edge> extends true ? EmptyRecord : EdgeSpec<Edge, 'request', 'provides'>,
  EdgeConsumes<Edge, 'request'>,
  EdgeSpec<Edge, 'response', 'needs'>,
  IsSameSpaceEdge<Edge> extends true ? EmptyRecord : EdgeSpec<Edge, 'response', 'provides'>,
  IsSameSpaceEdge<Edge> extends true ? readonly [] : EdgeConsumes<Edge, 'response'>
>;

// Request type handed into a branch target: unconsumed keys keep their caller
// types, required or consumed-then-provided keys take the target type, and
// unconsumed optional-provided keys carry `CallerReq[K] | TargetReq[K]`.
type EdgeHandedOffReq<
  Meta extends BranchEdgeMeta,
  CallerReq,
  TReq = ResolveSpace<Meta['targetReq'], CallerReq>,
  P extends KeySpec<TReq> = AsKeySpec<TReq, Meta['reqProvides']>,
  C extends string = Meta['reqConsumes'][number],
> = Simplify<
  Pick<CallerReq, Exclude<keyof CallerReq, (keyof P & string) | C>>
  & { [K in RequiredSpecKeys<TReq, P>]: TReq[K] }
  & { [K in Exclude<OptionalSpecKeys<TReq, P> & keyof CallerReq, C>]: CallerReq[K] | TReq[K] }
  & { [K in Exclude<OptionalSpecKeys<TReq, P>, Exclude<keyof CallerReq, C>>]?: TReq[K] }
>;

type ExpectedNeedValue<TRes, CallerRes, K extends keyof TRes, Overwrite> =
  K extends Overwrite ? TRes[K] : K extends keyof CallerRes ? TRes[K] & CallerRes[K] : never;

// Response type accepted from a branch target: required needs must be present,
// consumed or required-provided keys may carry target types, and every other
// pass-through key must stay assignable to CallerRes (or be absent if foreign).
type EdgeExpectedTargetRes<
  Meta extends BranchEdgeMeta,
  CallerRes,
  TRes = ResolveSpace<Meta['targetRes'], CallerRes>,
  RN extends KeySpec<TRes> = AsKeySpec<TRes, Meta['resNeeds']>,
  RP extends KeySpec<CallerRes> = AsKeySpec<CallerRes, Meta['resProvides']>,
  Overwrite extends string = Meta['resConsumes'][number] | (RequiredSpecKeys<CallerRes, RP> & string),
> = Simplify<
  { [K in RequiredSpecKeys<TRes, RN>]: ExpectedNeedValue<TRes, CallerRes, K, Overwrite> }
  & { [K in OptionalSpecKeys<TRes, RN>]?: ExpectedNeedValue<TRes, CallerRes, K, Overwrite> }
  & { [K in Exclude<KnownKeys<TRes>, keyof RN>]?: K extends Overwrite ? TRes[K] : K extends keyof CallerRes ? CallerRes[K] : never }
  & { [K in Exclude<KnownKeys<CallerRes>, KnownKeys<TRes> | keyof RN | Overwrite>]?: CallerRes[K] }
>;

type ShortCircuitArm<Res, ShortCircuit> = ShortCircuit extends KeySpec<Res> ? PickSpec<Res, ShortCircuit> : never;

export interface StaticBranch<Req, Res, S, EdgesMeta extends Record<string, BranchEdgeMeta>> {
  readonly name: string;
  readonly to: <ExtReq extends Req = Req, ExtRes extends Res = Res, ExtS extends S = S>(
    targets: {
      readonly [K in keyof EdgesMeta]: PipelineTarget<
        EdgeHandedOffReq<EdgesMeta[K], ExtReq>,
        EdgeExpectedTargetRes<EdgesMeta[K], ExtRes>,
        ExtS
      >;
    },
  ) => Tail<ExtReq, ExtRes, ExtS>;
}

export interface DynamicBranch<Req, Res, S, EdgeMeta extends BranchEdgeMeta> {
  readonly name: string;
  readonly to: <ExtReq extends Req = Req, ExtRes extends Res = Res, ExtS extends S = S>(
    targets: Readonly<Record<string, PipelineTarget<
      EdgeHandedOffReq<EdgeMeta, ExtReq>,
      UnionToIntersection<EdgeExpectedTargetRes<EdgeMeta, ExtRes>>,
      ExtS
    >>>,
  ) => Tail<ExtReq, ExtRes, ExtS>;
}

export interface StageFactory<Req, Res, S> {
  step<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const ReqProvides extends ExactKeySpec<Req, ReqProvides> = EmptyRecord,
    const ReqConsumes extends ConsumesKey<Req> = readonly [],
    const ResNeeds extends ExactKeySpec<Res, ResNeeds> = EmptyRecord,
    const ResProvides extends ExactKeySpec<Res, ResProvides> = EmptyRecord,
    const ResConsumes extends ConsumesKey<Res> = readonly [],
    const ShortCircuit extends ExactKeySpec<Res, ShortCircuit> | undefined = undefined,
  >(decl: {
    readonly name: string;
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
    readonly shortCircuit?: ShortCircuit;
    readonly execute: (
      req: PassthroughRequest<PickSpec<Req, ReqNeeds>>,
      scope: StageScope<
        S,
        (req: PassthroughRequest<Handoff<Req, ReqNeeds, Req, ReqProvides, ReqConsumes>>) => Promise<PassthroughResponse<PickSpec<Res, ResNeeds>>>
      >,
    ) => Promise<
      | PassthroughResponse<Handoff<Res, ResNeeds, Res, ResProvides, ResConsumes>>
      | ShortCircuitArm<Res, ShortCircuit>
    >;
  }): Step<Req, Res, S>;

  // Dynamic branch
  branch<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const ShortCircuit extends ExactKeySpec<Res, ShortCircuit> | undefined = undefined,
    const Edge extends ValidatedBranchEdge<Req, Res, Edge> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: ReqNeeds;
    readonly to: DynamicTargetMarker<Edge>;
    readonly shortCircuit?: ShortCircuit;
    readonly execute: (
      req: PassthroughRequest<PickSpec<Req, ReqNeeds>>,
      scope: StageScope<
        S,
        never,
        Readonly<Record<string, EdgeCallFn<Req, Res, ReqNeeds, Edge> | undefined>>
      >,
    ) => Promise<
      | PassthroughResponse<EdgeHandoffReturn<Res, Edge>>
      | ShortCircuitArm<Res, ShortCircuit>
    >;
  }): DynamicBranch<Req, Res, S, EdgeTargetMetaOf<Edge>>;

  // Static named branch
  branch<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const ShortCircuit extends ExactKeySpec<Res, ShortCircuit> | undefined = undefined,
    const Edges extends ValidatedBranchEdges<Req, Res, Edges> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: ReqNeeds;
    readonly to: Edges & ValidatedBranchEdges<Req, Res, Edges> & { readonly [DYNAMIC_TARGET_BRAND]?: never };
    readonly shortCircuit?: ShortCircuit;
    readonly execute: (
      req: PassthroughRequest<PickSpec<Req, ReqNeeds>>,
      scope: StageScope<
        S,
        never,
        { readonly [K in keyof Edges]: EdgeCallFn<Req, Res, ReqNeeds, Edges[K]> }
      >,
    ) => Promise<
      | { [K in keyof Edges]: PassthroughResponse<EdgeHandoffReturn<Res, Edges[K]>> }[keyof Edges]
      | ShortCircuitArm<Res, ShortCircuit>
    >;
  }): StaticBranch<Req, Res, S, { readonly [K in keyof Edges & string]: EdgeTargetMetaOf<Edges[K]> }>;

  terminal<
    const ReqNeeds extends ExactKeySpec<Req, ReqNeeds> = EmptyRecord,
    const ResProvides extends ExactKeySpec<Res, ResProvides> = EmptyRecord,
  >(decl: {
    readonly name: string;
    readonly request?: ReqNeeds;
    readonly response: ResProvides;
    readonly execute: (
      req: PickSpec<Req, ReqNeeds>,
      scope: StageScope<S>,
    ) => Promise<PickSpec<Res, ResProvides>>;
  }): Tail<Req, Res, S>;
}

export interface Space<Req, Res, S = unknown> {
  readonly [SPACE_BRAND]: { readonly request: Req; readonly response: Res; readonly services: S };

  extend<ExtraReq = EmptyRecord, ExtraRes = EmptyRecord, ExtS extends S = S>(): Space<
    MergeSpace<Req, ExtraReq>,
    MergeSpace<Res, ExtraRes>,
    ExtS
  >;

  readonly stage: StageFactory<Req, Res, S>;

  compose<
    const ReqSpec extends ExactKeySpec<Req, ReqSpec>,
    const ResSpec extends ExactKeySpec<Res, ResSpec>,
  >(name: string, spec: {
    readonly request: ReqSpec;
    readonly response: ResSpec;
    readonly stages: readonly [...Step<Req, Res, S>[], Tail<Req, Res, S>];
  }): Pipeline<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S>;
}

const bindBranchTargets = (
  branch: BranchInternal,
  rawTargets: unknown,
): Tail<any, any, any> => {
  if (rawTargets === undefined || typeof rawTargets !== 'object' || rawTargets === null) {
    throw new Error(`Branch "${branch.name}".to() requires a targets object`);
  }
  const targetRecord = rawTargets as Record<string, unknown>;
  const targetKeys = Object.keys(targetRecord);

  if (branch.branchEdges.kind === 'named') {
    for (const edgeKey of branch.branchEdges.edges.keys()) {
      if (!Object.hasOwn(targetRecord, edgeKey)) {
        throw new Error(`Missing target for branch edge "${edgeKey}" on branch "${branch.name}"`);
      }
    }
    for (const targetKey of targetKeys) {
      if (!branch.branchEdges.edges.has(targetKey)) {
        throw new Error(`Unexpected target "${targetKey}" not declared on branch "${branch.name}"`);
      }
    }
  }

  const targetMap: Record<string, RawTargetRef> = {};
  for (const targetKey of targetKeys) {
    const ref = targetRecord[targetKey];
    if (getInternal(pipelineInternals, ref) === undefined && typeof ref !== 'function') {
      throw new Error(`Target "${targetKey}" on branch "${branch.name}" must be a Pipeline or a thunk returning a Pipeline`);
    }
    targetMap[targetKey] = ref as RawTargetRef;
  }

  const tailHandle = Object.freeze({ name: branch.name }) as unknown as Tail<any, any, any>;
  tailInternals.set(tailHandle, {
    kind: 'branch',
    branch,
    targets: Object.freeze(targetMap),
  });
  return tailHandle;
};

const buildPipelineDescriptor = (
  name: string,
  rawSpec: Record<string, unknown>,
): PipelineInternal => {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('compose requires a non-empty pipeline name');
  }
  const request = normalizeSpec(rawSpec.request as Record<string, unknown> | undefined, `pipeline "${name}".request`);
  const response = normalizeSpec(rawSpec.response as Record<string, unknown> | undefined, `pipeline "${name}".response`);

  const rawStages = rawSpec.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new Error(`Pipeline "${name}" stages must be a non-empty array ending with a terminal or bound branch`);
  }

  const steps: StepInternal[] = [];
  for (let i = 0; i < rawStages.length - 1; i += 1) {
    const rawStage = rawStages[i];
    const step = getInternal(stepInternals, rawStage);
    if (step === undefined) {
      const tail = getInternal(tailInternals, rawStage);
      if (tail !== undefined) {
        const tailName = tail.kind === 'terminal' ? tail.name : tail.branch.name;
        throw new Error(`Tail stage "${tailName}" in pipeline "${name}" must be the final entry in stages`);
      }
      const branch = getInternal(branchInternals, rawStage);
      if (branch !== undefined) {
        throw new Error(`Branch "${branch.name}" in pipeline "${name}" must be bound with .to(targets) as the final entry in stages`);
      }
      throw new Error(`Pipeline "${name}" stages[${i}] is not a valid step stage`);
    }
    steps.push(step);
  }

  const rawLast = rawStages[rawStages.length - 1];
  const tail: TailInternal | undefined = getInternal(tailInternals, rawLast);
  if (tail === undefined) {
    const branch = getInternal(branchInternals, rawLast);
    if (branch !== undefined) {
      throw new Error(`Branch "${branch.name}" in pipeline "${name}" must be bound with .to(targets)`);
    }
    const step = getInternal(stepInternals, rawLast);
    if (step !== undefined) {
      throw new Error(`Final stage "${step.name}" in pipeline "${name}" must be a terminal or bound branch stage`);
    }
    throw new Error(`Pipeline "${name}" final stage must be a valid terminal or bound branch stage`);
  }

  return { name, request, response, steps: Object.freeze(steps), tail };
};

const createSpace = <Req, Res, S>(): Space<Req, Res, S> => {
  const stage: StageFactory<Req, Res, S> = Object.freeze({
    step(rawDecl: Record<string, unknown>): Step<any, any, any> {
      const name = rawDecl.name as string;
      const request = normalizeStepRequest(rawDecl.request as Record<string, unknown> | undefined, `step "${name}".request`);
      const response = normalizeResponseEdge(rawDecl.response as Record<string, unknown> | undefined, `step "${name}".response`);
      const shortCircuitSpec = rawDecl.shortCircuit !== undefined
        ? normalizeSpec(rawDecl.shortCircuit as Record<string, unknown>, `step "${name}".shortCircuit`)
        : null;

      const handle = Object.freeze({ name }) as unknown as Step<any, any, any>;
      stepInternals.set(handle, {
        kind: 'step',
        name,
        request,
        response,
        shortCircuitSpec,
        execute: rawDecl.execute as StepInternal['execute'],
      });
      return handle;
    },

    branch(rawDecl: Record<string, unknown>): StaticBranch<any, any, any, any> | DynamicBranch<any, any, any, any> {
      const name = rawDecl.name as string;
      const requestNeeds = normalizeSpec(rawDecl.request as Record<string, unknown> | undefined, `branch "${name}".request`);
      const shortCircuitSpec = rawDecl.shortCircuit !== undefined
        ? normalizeSpec(rawDecl.shortCircuit as Record<string, unknown>, `branch "${name}".shortCircuit`)
        : null;

      const rawTo = rawDecl.to as Record<string, unknown> | undefined;
      if (rawTo === undefined || typeof rawTo !== 'object' || rawTo === null) {
        throw new Error(`Branch "${name}" must declare to edges`);
      }

      let branchEdges: BranchEdgesInternal;
      if (DYNAMIC_TARGET_BRAND in rawTo) {
        branchEdges = {
          kind: 'dynamic',
          edge: normalizeBranchEdge((rawTo as unknown as DynamicTargetMarker<Record<string, unknown>>).edge, `branch "${name}".to(dynamic)`),
        };
      } else {
        const edgeNames = Object.keys(rawTo);
        if (edgeNames.length === 0) throw new Error(`Named branch "${name}" must declare at least one edge`);
        const edges = new Map<string, NormalizedBranchEdge>();
        for (const edgeName of edgeNames) {
          edges.set(edgeName, normalizeBranchEdge(rawTo[edgeName] as Record<string, unknown>, `branch "${name}".to.${edgeName}`));
        }
        branchEdges = { kind: 'named', edges };
      }

      const internal: BranchInternal = {
        name,
        requestNeeds,
        shortCircuitSpec,
        branchEdges,
        execute: rawDecl.execute as BranchInternal['execute'],
      };

      const handle = Object.freeze({
        name,
        to: (targets: unknown) => bindBranchTargets(internal, targets),
      }) as unknown as StaticBranch<any, any, any, any>;
      branchInternals.set(handle, internal);
      return handle;
    },

    terminal(rawDecl: Record<string, unknown>): Tail<any, any, any> {
      const name = rawDecl.name as string;
      if (rawDecl.response === undefined) {
        throw new Error(`Terminal "${name}" must declare response`);
      }
      const requestNeeds = normalizeSpec(rawDecl.request as Record<string, unknown> | undefined, `terminal "${name}".request`);
      const responseSpec = normalizeSpec(rawDecl.response as Record<string, unknown>, `terminal "${name}".response`);

      const handle = Object.freeze({ name }) as unknown as Tail<any, any, any>;
      tailInternals.set(handle, {
        kind: 'terminal',
        name,
        requestNeeds,
        responseSpec,
        execute: rawDecl.execute as StepInternal['execute'],
      });
      return handle;
    },
  }) as unknown as StageFactory<Req, Res, S>;

  const space: Space<Req, Res, S> = {
    extend() {
      return createSpace();
    },

    stage,

    compose(name: string, rawSpec: Record<string, unknown>): Pipeline<any, any, any> {
      const descriptor = buildPipelineDescriptor(name, rawSpec);
      const pipelineHandle = Object.freeze({ name: descriptor.name }) as unknown as Pipeline<any, any, any>;
      pipelineInternals.set(pipelineHandle, descriptor);
      return pipelineHandle;
    },
  } as Space<Req, Res, S>;

  knownSpaces.add(space);
  return space;
};

export const defineSpace = <Req = EmptyRecord, Res = EmptyRecord, S = unknown>(): Space<Req, Res, S> =>
  createSpace<Req, Res, S>();
