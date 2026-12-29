import type { CallOptions, StageScope } from '../scope.ts';
import { createStepHandle, createTailHandle, DYNAMIC_TARGET_BRAND } from '../spec.ts';
import type {
  AnyServiceMarker,
  DynamicTargetMarker,
  EmptyRecord,
  PassthroughRequest,
  PassthroughResponse,
  PickTypedSpec,
  ServiceNeedsOf,
  ServiceOf,
  ServiceProvidesOf,
  ServiceWriteKeys,
  ServiceWriteSlice,
  StageServiceDecl,
  Step,
  Tail,
  TypedHandoff,
  TypedKeySlice,
  TypedKeySpec,
  ValidServiceDecl,
} from '../spec.ts';
import {
  branchInternals,
  getInternal,
  normalizeBranchEdge,
  normalizeDirectionEdge,
  normalizeStageServices,
  normalizeStageSpec,
  pipelineInternals,
  stepInternals,
  tailInternals,
  validateServiceMarker,
} from './ir.ts';
import type {
  BranchEdgesInternal,
  BranchInternal,
  NormalizedBranchEdge,
  RawTargetRef,
  StageExecuteFn,
} from './ir.ts';
import type {
  BranchEdgeDecl,
  DynamicBranch,
  EdgeCallFn,
  EdgeConsumes,
  EdgeHandoffReturn,
  StaticBranch,
} from './types.ts';

type ShortCircuitWrite<SC> = SC extends TypedKeySpec ? TypedKeySlice<SC> : never;
type ShortCircuitKeys<SC> = SC extends TypedKeySpec ? keyof SC & string : never;
type ShortCircuitArm<SC> = SC extends TypedKeySpec ? PickTypedSpec<SC> : never;

const isDynamicTargetMarker = (value: object): value is DynamicTargetMarker<Record<string, unknown>> =>
  DYNAMIC_TARGET_BRAND in value;

const bindBranchTargets = <
  ReqRead,
  ReqKeys extends string,
  ResWrite,
  ResKeys extends string,
  S,
  SWrite = Record<never, never>,
  SWriteKeys extends string = never,
>(
  branch: BranchInternal,
  rawTargets: unknown,
): Tail<ReqRead, ReqKeys, ResWrite, ResKeys, S, SWrite, SWriteKeys> => {
  if (typeof rawTargets === 'function') {
    if (branch.edges.kind !== 'dynamic') {
      throw new Error(`Named branch "${branch.name}".to() requires a targets object`);
    }
    const tailHandle = createTailHandle<ReqRead, ReqKeys, ResWrite, ResKeys, S, SWrite, SWriteKeys>(branch.name);
    tailInternals.set(tailHandle, {
      kind: 'branch',
      ...branch,
      targets: rawTargets as () => Readonly<Record<string, RawTargetRef>>,
    });
    return tailHandle;
  }
  if (rawTargets === undefined || typeof rawTargets !== 'object' || rawTargets === null) {
    throw new Error(`Branch "${branch.name}".to() requires a targets object`);
  }
  const targetRecord = rawTargets as Record<string, unknown>;
  const targetKeys = Object.keys(targetRecord);

  if (branch.edges.kind === 'named') {
    for (const edgeKey of branch.edges.edges.keys()) {
      if (!Object.hasOwn(targetRecord, edgeKey)) {
        throw new Error(`Missing target for branch edge "${edgeKey}" on branch "${branch.name}"`);
      }
    }
    for (const targetKey of targetKeys) {
      if (!branch.edges.edges.has(targetKey)) {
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

  const tailHandle = createTailHandle<ReqRead, ReqKeys, ResWrite, ResKeys, S, SWrite, SWriteKeys>(branch.name);
  tailInternals.set(tailHandle, {
    kind: 'branch',
    ...branch,
    targets: Object.freeze(targetMap),
  });
  return tailHandle;
};

export const defineStep = <
  const Svc extends StageServiceDecl | undefined = undefined,
  const ReqNeeds extends TypedKeySpec = EmptyRecord,
  const ReqProvides extends TypedKeySpec = EmptyRecord,
  const ReqConsumes extends readonly string[] = readonly [],
  const ResNeeds extends TypedKeySpec = EmptyRecord,
  const ResProvides extends TypedKeySpec = EmptyRecord,
  const ResConsumes extends readonly string[] = readonly [],
  const ShortCircuit extends TypedKeySpec | undefined = undefined,
>(decl: {
  readonly name: string;
  readonly services?: Svc & ValidServiceDecl<NoInfer<Svc>>;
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
    req: NoInfer<PassthroughRequest<PickTypedSpec<ReqNeeds>>>,
    scope: StageScope<
      ServiceNeedsOf<NoInfer<Svc>>,
      (
        req: NoInfer<PassthroughRequest<TypedHandoff<ReqNeeds, ReqProvides, ReqConsumes>>>,
        options?: CallOptions<ServiceProvidesOf<NoInfer<Svc>>>,
      ) => Promise<NoInfer<PassthroughResponse<PickTypedSpec<ResNeeds>>>>
    >,
  ) => Promise<
    | NoInfer<PassthroughResponse<TypedHandoff<ResNeeds, ResProvides, ResConsumes>>>
    | ShortCircuitArm<NoInfer<ShortCircuit>>
  >;
}): Step<
  TypedKeySlice<NoInfer<ReqNeeds>>,
  TypedKeySlice<NoInfer<ReqProvides>>,
  (keyof NoInfer<ReqNeeds> & string) | (keyof NoInfer<ReqProvides> & string) | NoInfer<ReqConsumes>[number],
  TypedKeySlice<NoInfer<ResNeeds>>,
  TypedKeySlice<NoInfer<ResProvides>> | ShortCircuitWrite<NoInfer<ShortCircuit>>,
  (keyof NoInfer<ResNeeds> & string) | (keyof NoInfer<ResProvides> & string) | NoInfer<ResConsumes>[number] | ShortCircuitKeys<NoInfer<ShortCircuit>>,
  ServiceNeedsOf<NoInfer<Svc>>,
  ServiceWriteSlice<ServiceProvidesOf<NoInfer<Svc>>>,
  ServiceWriteKeys<ServiceProvidesOf<NoInfer<Svc>>>
> => {
  const { name } = decl;
  const { allowsProvides } = normalizeStageServices(decl.services, `step "${name}".services`);
  const request = normalizeDirectionEdge(decl.request as Record<string, unknown> | undefined, `step "${name}".request`);
  const response = normalizeDirectionEdge(decl.response as Record<string, unknown> | undefined, `step "${name}".response`);
  const shortCircuit = decl.shortCircuit !== undefined
    ? normalizeStageSpec(decl.shortCircuit as Record<string, unknown>, `step "${name}".shortCircuit`)
    : null;

  const handle = createStepHandle<
    TypedKeySlice<NoInfer<ReqNeeds>>,
    TypedKeySlice<NoInfer<ReqProvides>>,
    (keyof NoInfer<ReqNeeds> & string) | (keyof NoInfer<ReqProvides> & string) | NoInfer<ReqConsumes>[number],
    TypedKeySlice<NoInfer<ResNeeds>>,
    TypedKeySlice<NoInfer<ResProvides>> | ShortCircuitWrite<NoInfer<ShortCircuit>>,
    (keyof NoInfer<ResNeeds> & string) | (keyof NoInfer<ResProvides> & string) | NoInfer<ResConsumes>[number] | ShortCircuitKeys<NoInfer<ShortCircuit>>,
    ServiceNeedsOf<NoInfer<Svc>>,
    ServiceWriteSlice<ServiceProvidesOf<NoInfer<Svc>>>,
    ServiceWriteKeys<ServiceProvidesOf<NoInfer<Svc>>>
  >(name);
  stepInternals.set(handle, {
    kind: 'step',
    name,
    request,
    response,
    shortCircuit,
    allowsServiceProvides: allowsProvides,
    execute: decl.execute as unknown as StageExecuteFn,
  });
  return handle;
};

export const defineTerminal = <
  const Svc extends AnyServiceMarker | undefined = undefined,
  const ReqNeeds extends TypedKeySpec = EmptyRecord,
  const ResProvides extends TypedKeySpec = EmptyRecord,
>(decl: {
  readonly name: string;
  readonly services?: Svc;
  readonly request?: ReqNeeds;
  readonly response: ResProvides;
  readonly execute: (
    req: PickTypedSpec<NoInfer<ReqNeeds>>,
    scope: StageScope<ServiceOf<NoInfer<Svc>>>,
  ) => Promise<PickTypedSpec<NoInfer<ResProvides>>>;
}): Tail<
  TypedKeySlice<NoInfer<ReqNeeds>>,
  keyof NoInfer<ReqNeeds> & string,
  TypedKeySlice<NoInfer<ResProvides>>,
  keyof NoInfer<ResProvides> & string,
  ServiceOf<NoInfer<Svc>>
> => {
  const { name } = decl;
  validateServiceMarker(decl.services, `terminal "${name}".services`);
  if ((decl as { response?: unknown }).response === undefined) {
    throw new Error(`Terminal "${name}" must declare response`);
  }
  const request = normalizeStageSpec(decl.request as Record<string, unknown> | undefined, `terminal "${name}".request`);
  const response = normalizeStageSpec(decl.response as Record<string, unknown>, `terminal "${name}".response`);

  const handle = createTailHandle<
    TypedKeySlice<NoInfer<ReqNeeds>>,
    keyof NoInfer<ReqNeeds> & string,
    TypedKeySlice<NoInfer<ResProvides>>,
    keyof NoInfer<ResProvides> & string,
    ServiceOf<NoInfer<Svc>>
  >(name);
  tailInternals.set(handle, {
    kind: 'terminal',
    name,
    request,
    response,
    execute: decl.execute as unknown as StageExecuteFn,
  });
  return handle;
};

export function defineBranch<
  const Svc extends StageServiceDecl | undefined = undefined,
  const ReqNeeds extends TypedKeySpec = EmptyRecord,
  const ShortCircuit extends TypedKeySpec | undefined = undefined,
  const Edge extends BranchEdgeDecl = EmptyRecord,
>(decl: {
  readonly name: string;
  readonly services?: Svc & ValidServiceDecl<NoInfer<Svc>>;
  readonly request?: ReqNeeds;
  readonly to: DynamicTargetMarker<Edge>;
  readonly shortCircuit?: ShortCircuit;
  readonly execute: (
    req: PassthroughRequest<PickTypedSpec<NoInfer<ReqNeeds>>>,
    scope: StageScope<
      ServiceNeedsOf<NoInfer<Svc>>,
      never,
      Readonly<Record<string, EdgeCallFn<NoInfer<ReqNeeds>, NoInfer<Edge>, ServiceProvidesOf<NoInfer<Svc>>> | undefined>>
    >,
  ) => Promise<
    | PassthroughResponse<EdgeHandoffReturn<NoInfer<Edge>>>
    | ShortCircuitArm<NoInfer<ShortCircuit>>
  >;
}): DynamicBranch<
  TypedKeySlice<NoInfer<ReqNeeds>>,
  (keyof NoInfer<ReqNeeds> & string) | EdgeConsumes<NoInfer<Edge>, 'request'>[number],
  ShortCircuitWrite<NoInfer<ShortCircuit>>,
  ShortCircuitKeys<NoInfer<ShortCircuit>>,
  ServiceNeedsOf<NoInfer<Svc>>,
  NoInfer<Edge>,
  ServiceWriteSlice<ServiceProvidesOf<NoInfer<Svc>>>,
  ServiceWriteKeys<ServiceProvidesOf<NoInfer<Svc>>>
>;
export function defineBranch<
  const Svc extends StageServiceDecl | undefined = undefined,
  const ReqNeeds extends TypedKeySpec = EmptyRecord,
  const ShortCircuit extends TypedKeySpec | undefined = undefined,
  const Edges extends Readonly<Record<string, BranchEdgeDecl>> = EmptyRecord,
>(decl: {
  readonly name: string;
  readonly services?: Svc & ValidServiceDecl<NoInfer<Svc>>;
  readonly request?: ReqNeeds;
  readonly to: Edges & { readonly [DYNAMIC_TARGET_BRAND]?: never };
  readonly shortCircuit?: ShortCircuit;
  readonly execute: (
    req: PassthroughRequest<PickTypedSpec<NoInfer<ReqNeeds>>>,
    scope: StageScope<
      ServiceNeedsOf<NoInfer<Svc>>,
      never,
      { readonly [K in keyof NoInfer<Edges>]: EdgeCallFn<NoInfer<ReqNeeds>, NoInfer<Edges>[K], ServiceProvidesOf<NoInfer<Svc>>> }
    >,
  ) => Promise<
    | { [K in keyof NoInfer<Edges>]: PassthroughResponse<EdgeHandoffReturn<NoInfer<Edges>[K]>> }[keyof NoInfer<Edges>]
    | ShortCircuitArm<NoInfer<ShortCircuit>>
  >;
}): StaticBranch<
  TypedKeySlice<NoInfer<ReqNeeds>>,
  (keyof NoInfer<ReqNeeds> & string) | { [K in keyof NoInfer<Edges>]: EdgeConsumes<NoInfer<Edges>[K], 'request'>[number] }[keyof NoInfer<Edges>],
  ShortCircuitWrite<NoInfer<ShortCircuit>>,
  ShortCircuitKeys<NoInfer<ShortCircuit>>,
  ServiceNeedsOf<NoInfer<Svc>>,
  NoInfer<Edges>,
  ServiceWriteSlice<ServiceProvidesOf<NoInfer<Svc>>>,
  ServiceWriteKeys<ServiceProvidesOf<NoInfer<Svc>>>
>;
export function defineBranch(
  rawDecl: Record<string, unknown>,
): { readonly name: string; readonly to: (targets: any) => Tail<any, any, any, any, any, any, any> } {
  const name = rawDecl.name as string;
  const { allowsProvides } = normalizeStageServices(rawDecl.services, `branch "${name}".services`);
  const request = normalizeStageSpec(rawDecl.request as Record<string, unknown> | undefined, `branch "${name}".request`);
  const shortCircuit = rawDecl.shortCircuit !== undefined
    ? normalizeStageSpec(rawDecl.shortCircuit as Record<string, unknown>, `branch "${name}".shortCircuit`)
    : null;

  const rawTo = rawDecl.to as Record<string, unknown> | undefined;
  if (rawTo === undefined || typeof rawTo !== 'object' || rawTo === null) {
    throw new Error(`Branch "${name}" must declare to edges`);
  }

  let edges: BranchEdgesInternal;
  if (isDynamicTargetMarker(rawTo)) {
    edges = {
      kind: 'dynamic',
      edge: normalizeBranchEdge(rawTo.edge, `branch "${name}".to(dynamic)`),
    };
  } else {
    const edgeNames = Object.keys(rawTo);
    if (edgeNames.length === 0) throw new Error(`Named branch "${name}" must declare at least one edge`);
    const edgeMap = new Map<string, NormalizedBranchEdge>();
    for (const edgeName of edgeNames) {
      edgeMap.set(edgeName, normalizeBranchEdge(rawTo[edgeName] as Record<string, unknown>, `branch "${name}".to.${edgeName}`));
    }
    edges = { kind: 'named', edges: edgeMap };
  }

  const internal: BranchInternal = {
    name,
    request,
    shortCircuit,
    allowsServiceProvides: allowsProvides,
    edges,
    execute: rawDecl.execute as StageExecuteFn,
  };

  const handle = Object.freeze({
    name,
    to: (targets: unknown) => bindBranchTargets<any, any, any, any, any, any, any>(internal, targets),
  });
  branchInternals.set(handle, internal);
  return handle;
}
