import { parseKeyMap } from './declarations.ts';
import type {
  CheckedKeyMap,
  ExactEqual,
  FactShapeFromMap,
  KeyMap,
  Keys,
  ParsedHandoff,
  ParsedIntoEdge,
} from './declarations.ts';
import { EMPTY_HANDLES, isObject, plainRecordEntries } from './facts.ts';
import type { SpaceHandles } from './facts.ts';
import { sharesLineage } from './space.ts';
import type { SpaceLineage } from './space.ts';
import { definitionOf } from './stage.ts';
import type { IntoEdgeUses, Stage, StageDefinition, StageUses } from './stage.ts';

declare const pipelineType: unique symbol;
declare const composedEntryType: unique symbol;
declare const entryType: unique symbol;

export interface PipelineReference<in S> {
  readonly name: string;
  readonly [pipelineType]: { readonly services: (services: S) => void };
}

export interface Pipeline<in I, out O, in S = object, out IK = keyof I, out OK = keyof O> extends PipelineReference<S> {
  readonly [pipelineType]: PipelineReference<S>[typeof pipelineType] & {
    readonly invoke: (facts: I) => O;
    readonly inputKeys: IK;
    readonly outputKeys: OK;
  };
}

// Type aliases (not generic interfaces) so TypeScript checks `keyof I` directly
// instead of short-circuiting on mutual assignability of `{ a }` and `{ a; extra? }`.
export type ComposedPipeline<I, O, S = object> = Pipeline<I, O, S, keyof I, keyof O> & {
  readonly [composedEntryType]: (inputKey: keyof I) => keyof I;
};

export type Entry<I, O, S = object> = Pipeline<I, O, S, keyof I, keyof O> & {
  readonly [entryType]: (inputKey: keyof I) => keyof I;
};

type TargetSource<S> = PipelineReference<S> | (() => PipelineReference<S>);
type Targets<S> = Readonly<Record<string, TargetSource<S>>>;

type MatchesSpace<Space, Used> = [keyof Used] extends [keyof Space]
  ? false extends {
    [K in keyof Used & keyof Space]: ExactEqual<Used[K], Space[K]>;
  }[keyof Used & keyof Space]
    ? false
    : true
  : false;

type KnownKeys<K> = string extends K ? never : K;

type ConsumesInSpace<Space, Consumed> = [KnownKeys<Consumed>] extends [keyof Space] ? true : false;

type CheckStageValues<Rq, Rs, Used extends StageUses> = false extends
  | MatchesSpace<Rq, Used['requestNeeds']>
  | MatchesSpace<Rq, Used['requestProvides']>
  | ConsumesInSpace<Rq, Used['requestConsumes']>
  | MatchesSpace<Rs, Used['responseNeeds']>
  | MatchesSpace<Rs, Used['responseProvides']>
  | ConsumesInSpace<Rs, Used['responseConsumes']>
  ? false
  : true;

type CheckThroughStage<Rq, Rs, T> = T extends Stage<never, infer Used>
  ? Used['kind'] extends 'through'
    ? CheckStageValues<Rq, Rs, Used> extends true ? T : never
    : never
  : never;

type CheckEndingStage<Rq, Rs, T> = T extends Stage<never, infer Used>
  ? Used['kind'] extends 'into' | 'return'
    ? CheckStageValues<Rq, Rs, Used> extends true ? T : never
    : never
  : never;

type StageList<Rq, Rs, L extends readonly Stage<never>[]> = { [K in keyof L]: CheckThroughStage<Rq, Rs, L[K]> };

type RequiredProperties<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];
type Satisfies<Have, Need, Shared extends keyof Have & keyof Need = keyof Have & keyof Need> =
  [Pick<Have, Shared>] extends [Pick<Need, RequiredProperties<Need> | Shared>] ? true : false;

type StageResponseConsumes<T> = T extends Stage<never, infer U> ? KnownKeys<U['responseConsumes']> : never;

type EdgeSuppliedValue<Rq, U extends IntoEdgeUses, K extends PropertyKey> =
  K extends KnownKeys<U['requestConsumes']>
    ? never
    : K extends keyof U['requestProvidesRequired']
      ? U['requestProvidesRequired'][K]
      : K extends keyof U['requestProvidesOptional']
        ? K extends keyof Rq
          ? Rq[K] | U['requestProvidesOptional'][K]
          : U['requestProvidesOptional'][K]
        : K extends keyof Rq
          ? Rq[K]
          : never;

type CheckInput<
  Rq,
  I,
  IK,
  U extends IntoEdgeUses,
  SuppliedKeys = Exclude<keyof Rq, KnownKeys<U['requestConsumes']>> | keyof U['requestProvides'],
> =
  [RequiredProperties<I> & IK] extends [SuppliedKeys]
    ? false extends {
      [K in IK & keyof I & SuppliedKeys]: [EdgeSuppliedValue<Rq, U, K>] extends [Required<I>[K]] ? true : false;
    }[IK & keyof I & SuppliedKeys]
      ? false
      : true
    : false;

type CheckOutput<
  Rs,
  O,
  OK,
  AllowedPassThrough extends string,
  U extends IntoEdgeUses,
  PassThrough = Exclude<OK, KnownKeys<U['replaces']>>,
> = false extends
  | Satisfies<O, U['needs']>
  | ([PassThrough] extends [keyof Rs & AllowedPassThrough] ? true : false)
  | (false extends {
    [K in PassThrough & keyof O & keyof Rs]: [Required<O>[K]] extends [Rs[K]] ? true : false;
  }[PassThrough & keyof O & keyof Rs]
    ? false
    : true)
  ? false
  : true;

type Resolved<T> = T extends () => infer P ? P : T;
type CheckTarget<Rq, Rs, AllowedPassThrough extends string, T, U extends IntoEdgeUses> =
  Resolved<T> extends Pipeline<infer I, infer O, never, infer IK, infer OK>
    ? false extends CheckInput<Rq, I, IK, U> | CheckOutput<Rs, O, OK, AllowedPassThrough, U>
      ? never
      : T
    : never;

type TargetsUsed<E> = E extends Stage<never, infer Used> ? Used['into'] : { readonly kind: 'none' };

type CheckTargets<Rq, Rs, AllowedPassThrough extends string, E, T> =
  TargetsUsed<E> extends { readonly kind: 'homogeneous'; readonly edge: infer U extends IntoEdgeUses }
    ? { readonly [K in keyof T]: CheckTarget<Rq, Rs, AllowedPassThrough, T[K], U> }
    : TargetsUsed<E> extends { readonly kind: 'named'; readonly edges: infer Edges extends Readonly<Record<string, IntoEdgeUses>> }
      ? { readonly [K in keyof T]: K extends keyof Edges ? CheckTarget<Rq, Rs, AllowedPassThrough, T[K], Edges[K]> : never }
        & { readonly [K in keyof Edges]: K extends keyof T ? unknown : never }
      : { readonly [K in keyof T]: never };

type TargetsRequirement<E> =
  TargetsUsed<E> extends { readonly kind: 'none' }
    ? unknown
    : { readonly targets: unknown };

export interface Compose<Rq, Rs, S> {
  <
    const I extends KeyMap,
    const O extends KeyMap,
    const L extends readonly Stage<S>[],
    const E extends Stage<S>,
    const T extends Targets<S> = Record<never, never>,
  >(name: string, options: {
    readonly entry: I & CheckedKeyMap<Rq, NoInfer<I>>;
    readonly exit: O & CheckedKeyMap<Rs, NoInfer<O>>;
    readonly stages: L & StageList<Rq, Rs, NoInfer<L>>;
    readonly ending: E & CheckEndingStage<Rq, Rs, NoInfer<E>>;
    readonly targets?: T & CheckTargets<
      Rq,
      Rs,
      (keyof NoInfer<O> & string) | StageResponseConsumes<NoInfer<L>[number]>,
      NoInfer<E>,
      NoInfer<T>
    >;
  } & TargetsRequirement<NoInfer<E>>): ComposedPipeline<FactShapeFromMap<Rq, I>, FactShapeFromMap<Rs, O>, S>;
}

interface Target {
  readonly assembly: Assembly;
  readonly declaration: ParsedIntoEdge;
}

export interface Assembly {
  readonly name: string;
  readonly space: SpaceLineage;
  readonly entry: Keys;
  readonly exit: Keys;
  readonly handles: SpaceHandles;
  readonly stages: readonly StageDefinition[];
  readonly targets: ReadonlyMap<string, Target>;
}

type Definition = Omit<Assembly, 'targets'> & {
  readonly supplied: ReadonlyMap<string, TargetSource<never>>;
  readonly available: Keys;
};

type ReachableOrigins = Map<string, Set<SpaceLineage>>;

const definitions = new WeakMap<object, Definition>();
const assemblies = new WeakMap<Definition, Assembly>();
const entries = new WeakMap<object, Assembly>();

const pipelineLabel = (value: unknown): string =>
  isObject(value) && typeof (value as { name?: unknown }).name === 'string'
    ? ` "${(value as { name: string }).name}"`
    : '';

export const entryAssembly = (entry: PipelineReference<never> & { readonly [entryType]: unknown }): Assembly => {
  const assembly = isObject(entry) ? entries.get(entry) : undefined;
  if (!assembly) throw new TypeError(`Expected a checked entry for pipeline${pipelineLabel(entry)}`);
  return assembly;
};

const apply = (available: Map<string, boolean>, declaration: ParsedHandoff): void => {
  for (const key of declaration.consumes) available.delete(key);
  for (const [key, isRequired] of declaration.provides) {
    available.set(key, isRequired || available.get(key) === true);
  }
};

const requireGuaranteed = (available: Keys, needs: Keys, where: string): void => {
  for (const [key, isRequired] of needs) {
    if (isRequired && available.get(key) !== true) throw new TypeError(`${where} does not guarantee "${key}"`);
  }
};

const join = (paths: readonly Keys[]): Map<string, boolean> => {
  const keys = new Set(paths.flatMap(path => [...path.keys()]));
  return new Map([...keys].map(key => [key, paths.every(path => path.get(key) === true)]));
};

const keysEqual = (left: Keys | undefined, right: Keys | undefined): boolean => {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
};

const match = (declared: Keys, derived: Keys, where: string): void => {
  for (const key of new Set([...declared.keys(), ...derived.keys()])) {
    if (declared.get(key) !== derived.get(key)) throw new TypeError(`${where} disagrees with the stages on "${key}"`);
  }
};

const validateRequest = (name: string, entry: Keys, stages: readonly StageDefinition[]): Keys => {
  const external = new Map<string, boolean>();
  const available = new Map<string, boolean>();
  const consumed = new Set<string>();
  const need = (where: string, needs: Keys): void => {
    for (const [key, isRequired] of needs) {
      if (available.get(key) === true || (!isRequired && available.has(key))) continue;
      if (consumed.has(key)) {
        if (isRequired) throw new TypeError(`${where} requires "${key}" after it was consumed`);
        continue;
      }
      external.set(key, isRequired);
      available.set(key, isRequired);
    }
  };
  for (const stage of stages) {
    need(stage.name, stage.requestNeeds);
    if (stage.through) {
      for (const key of stage.through.request.consumes) consumed.add(key);
      apply(available, stage.through.request);
    }
  }
  match(entry, external, `${name} entry`);
  return available;
};

const deriveAssemblyExit = (
  assembly: Assembly,
  derived: ReadonlyMap<Assembly, Keys | undefined>,
  checkRequirements: boolean,
): Keys | undefined => {
  const { name, stages, targets } = assembly;
  const ending = stages.at(-1)!;
  const endingPaths: Keys[] = [];
  for (const [key, target] of targets) {
    const targetExit = derived.get(target.assembly);
    if (!targetExit) continue;
    if (checkRequirements) {
      requireGuaranteed(targetExit, target.declaration.response.needs, `${name} into "${key}" response`);
    }
    const after = new Map(targetExit);
    apply(after, target.declaration.response);
    endingPaths.push(after);
  }
  if (ending.answer) endingPaths.push(ending.answer);

  // When a homogeneous dynamic target map is empty and the ending declares no
  // in-place return, derive the ending's exit shape from the edge's own
  // response contract so empty plugin registries assemble cleanly.
  if (endingPaths.length === 0 && ending.into?.kind === 'homogeneous' && targets.size === 0) {
    const edgeResponse = ending.into.edge.response;
    if (edgeResponse.needs.size > 0 || edgeResponse.provides.size > 0 || stages.every(stage => !stage.answer)) {
      const after = new Map(edgeResponse.needs);
      apply(after, edgeResponse);
      endingPaths.push(after);
    }
  }

  let response: Keys | undefined = endingPaths.length > 0 ? join(endingPaths) : undefined;
  for (let index = stages.length - 2; index >= 0; index -= 1) {
    const stage = stages[index]!;
    const paths: Keys[] = [];
    if (stage.through && response) {
      const { response: declaration } = stage.through;
      if (checkRequirements) requireGuaranteed(response, declaration.needs, `${stage.name} child response`);
      const after = new Map(response);
      apply(after, declaration);
      paths.push(after);
    }
    if (stage.answer) paths.push(stage.answer);
    response = paths.length > 0 ? join(paths) : undefined;
  }
  return response;
};

const validateSingleResponse = (assembly: Assembly): void => {
  const derived = new Map<Assembly, Keys | undefined>();
  const finalExit = deriveAssemblyExit(assembly, derived, true);
  if (!finalExit) throw new TypeError(`Pipeline "${assembly.name}" has no terminating response path`);
  match(assembly.exit, finalExit, `${assembly.name} exit`);
};

const validateReachableResponses = (pending: ReadonlyMap<Definition, Assembly>): void => {
  const derived = new Map<Assembly, Keys | undefined>();
  for (const assembly of pending.values()) derived.set(assembly, undefined);
  for (const assembly of pending.values()) {
    for (const target of assembly.targets.values()) {
      if (!derived.has(target.assembly)) derived.set(target.assembly, target.assembly.exit);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const assembly of pending.values()) {
      const next = deriveAssemblyExit(assembly, derived, false);
      if (!keysEqual(derived.get(assembly), next)) {
        derived.set(assembly, next);
        changed = true;
      }
    }
  }

  for (const assembly of pending.values()) {
    const finalExit = deriveAssemblyExit(assembly, derived, true);
    if (!finalExit) throw new TypeError(`Pipeline "${assembly.name}" has no terminating response path`);
    match(assembly.exit, finalExit, `${assembly.name} exit`);
  }
};

const cloneOrigins = (state: ReachableOrigins): ReachableOrigins => {
  const copy: ReachableOrigins = new Map();
  for (const [key, origins] of state) copy.set(key, new Set(origins));
  return copy;
};

const applyHandoffOrigins = (state: ReachableOrigins, handoff: ParsedHandoff, writerSpace: SpaceLineage): void => {
  for (const key of handoff.consumes) state.delete(key);
  for (const [key, isRequired] of handoff.provides) {
    if (isRequired) {
      state.set(key, new Set([writerSpace]));
    } else {
      const origins = state.get(key) ?? new Set<SpaceLineage>();
      origins.add(writerSpace);
      state.set(key, origins);
    }
  }
};

const mergeOrigins = (destination: ReachableOrigins, source: ReachableOrigins): boolean => {
  let changed = false;
  for (const [key, origins] of source) {
    let dest = destination.get(key);
    if (!dest) {
      dest = new Set();
      destination.set(key, dest);
      changed = true;
    }
    for (const origin of origins) {
      if (!dest.has(origin)) {
        dest.add(origin);
        changed = true;
      }
    }
  }
  return changed;
};

const edgeOriginsAfter = (
  afterStages: ReachableOrigins,
  ending: StageDefinition,
  declaration: ParsedIntoEdge,
): ReachableOrigins => {
  const edgeState = cloneOrigins(afterStages);
  applyHandoffOrigins(edgeState, declaration.request, declaration.targetSpace ?? ending.space);
  return edgeState;
};

// Whole-graph reachability from the root entry: propagates reachable keys and
// their originating FactSpace lineages across all reachable `into` edges
// (including cycles and previously assembled targets) so unreachable or
// consumed optional keys pass without fake declarations while keys reachable
// from incompatible outer, caller, or sibling spaces are rejected.
const validateReachableRequests = (root: Assembly): void => {
  const reachable: Assembly[] = [root];
  const seen = new Set<Assembly>(reachable);
  for (const current of reachable) {
    for (const target of current.targets.values()) {
      if (!seen.has(target.assembly)) {
        seen.add(target.assembly);
        reachable.push(target.assembly);
      }
    }
  }

  const incoming = new Map<Assembly, ReachableOrigins>(reachable.map(assembly => [assembly, new Map()]));
  const rootIncoming = incoming.get(root)!;
  for (const key of root.entry.keys()) rootIncoming.set(key, new Set([root.space]));

  const beforeEnding = new Map<Assembly, ReachableOrigins>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const assembly of reachable) {
      const afterStages = cloneOrigins(incoming.get(assembly)!);
      for (const stage of assembly.stages) {
        if (stage.through) applyHandoffOrigins(afterStages, stage.through.request, stage.space);
      }
      beforeEnding.set(assembly, afterStages);
      const ending = assembly.stages.at(-1)!;
      for (const target of assembly.targets.values()) {
        const edgeState = edgeOriginsAfter(afterStages, ending, target.declaration);
        if (mergeOrigins(incoming.get(target.assembly)!, edgeState)) changed = true;
      }
    }
  }

  for (const assembly of reachable) {
    const afterStages = beforeEnding.get(assembly)!;
    const ending = assembly.stages.at(-1)!;
    for (const [key, { declaration, assembly: linked }] of assembly.targets) {
      const edgeState = edgeOriginsAfter(afterStages, ending, declaration);
      const where = `${assembly.name} into "${key}" request`;
      for (const [fact, isRequired] of linked.entry) {
        if (isRequired) continue;
        const origins = edgeState.get(fact);
        if (!origins) continue;
        for (const origin of origins) {
          if (!sharesLineage(origin, linked.space)) {
            throw new TypeError(`${where} passes optional target key "${fact}" from an incompatible fact space`);
          }
        }
      }
    }
  }
};

const parseTargets = (targets: Targets<never> | undefined, where: string): ReadonlyMap<string, TargetSource<never>> => {
  if (targets === undefined) return new Map();
  const map = new Map<string, TargetSource<never>>();
  for (const [key, source] of plainRecordEntries(targets, `${where} targets`, 'plain record')) {
    if ((typeof source !== 'object' || source === null) && typeof source !== 'function') {
      throw new TypeError(`${where} target "${key}" must be a pipeline or target thunk`);
    }
    map.set(key, source as TargetSource<never>);
  }
  return map;
};

interface ComposeOptions {
  readonly entry: KeyMap;
  readonly exit: KeyMap;
  readonly stages: readonly Stage<never>[];
  readonly ending: Stage<never>;
  readonly targets?: Targets<never>;
}

export const composeFor = <Rq, Rs, S>(
  space: SpaceLineage,
  handles: SpaceHandles = EMPTY_HANDLES,
): Compose<Rq, Rs, S> => ((name: string, options: ComposeOptions) => {
  if (typeof name !== 'string' || !name) throw new TypeError('Pipeline name must be a non-empty string');
  const stages = options.stages.map(definitionOf);
  for (const stage of stages) {
    if (!stage.through) throw new TypeError(`Stage "${stage.name}" requires through before ending`);
  }
  const ending = definitionOf(options.ending);
  if (ending.through) throw new TypeError(`Ending "${ending.name}" declares through`);
  stages.push(ending);

  const entry = parseKeyMap(options.entry, `${name} entry`);
  const exit = parseKeyMap(options.exit, `${name} exit`);
  const supplied = parseTargets(options.targets, name);

  if (ending.into) {
    if (ending.into.kind === 'named') {
      for (const key of supplied.keys()) {
        if (!ending.into.edges.has(key)) throw new TypeError(`Ending "${ending.name}" has an undeclared target "${key}"`);
      }
      for (const key of ending.into.edges.keys()) {
        if (!supplied.has(key)) throw new TypeError(`Ending "${ending.name}" has no target "${key}"`);
      }
    }
  } else if (supplied.size > 0) {
    throw new TypeError(`Ending "${ending.name}" does not declare into targets`);
  }

  const available = validateRequest(name, entry, stages);
  if (!ending.into) validateSingleResponse({ name, space, entry, exit, handles, stages, targets: new Map() });

  const pipeline = Object.freeze({ name }) as ComposedPipeline<never, never, S>;
  definitions.set(pipeline, { name, space, entry, exit, handles, stages, supplied, available });
  return pipeline;
}) as unknown as Compose<Rq, Rs, S>;

export const asEntry = <I, O, S>(pipeline: ComposedPipeline<I, O, S>): Entry<I, O, S> => {
  const pending = new Map<Definition, Assembly>();
  const visit = (target: PipelineReference<never>): Assembly => {
    const definition = isObject(target) ? definitions.get(target) : undefined;
    if (!definition) throw new TypeError(`Expected a composed pipeline${pipelineLabel(target)}`);
    const resolved = assemblies.get(definition) ?? pending.get(definition);
    if (resolved) return resolved;

    const { name, space, entry, exit, handles, stages, supplied, available } = definition;
    const targets = new Map<string, Target>();
    const assembly: Assembly = { name, space, entry, exit, handles, stages, targets };
    pending.set(definition, assembly);

    const ending = stages.at(-1)!;
    if (ending.into) {
      for (const [key, source] of supplied) {
        const declaration = ending.into.kind === 'named' ? ending.into.edges.get(key)! : ending.into.edge;
        const resolvedTarget = typeof source === 'function' ? source() : source;
        const linked = visit(resolvedTarget);
        const after = new Map(available);
        apply(after, declaration.request);
        requireGuaranteed(after, linked.entry, `${name} into "${key}" request`);
        targets.set(key, { assembly: linked, declaration });
      }
    }
    return assembly;
  };
  const assembly = visit(pipeline);
  validateReachableResponses(pending);
  validateReachableRequests(assembly);
  for (const [definition, linked] of pending) assemblies.set(definition, linked);
  entries.set(pipeline, assembly);
  return pipeline as unknown as Entry<I, O, S>;
};
