import {
  branchInternals,
  getInternal,
  knownSpaces,
  normalizeBranchEdge,
  normalizeDirectionEdge,
  normalizeSpec,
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
  StageExecuteFn,
  StepInternal,
  TailInternal,
} from './ir.ts';
import type { DynamicBranch, Space, StageFactory, StaticBranch } from './types.ts';
import { DYNAMIC_TARGET_BRAND } from '../spec.ts';
import type {
  DynamicTargetMarker,
  EmptyRecord,
  Pipeline,
  Step,
  Tail,
} from '../spec.ts';

const isDynamicTargetMarker = (value: object): value is DynamicTargetMarker<Record<string, unknown>> =>
  DYNAMIC_TARGET_BRAND in value;

const bindBranchTargets = (
  branch: BranchInternal,
  rawTargets: unknown,
): Tail<any, any, any> => {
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

  const tailHandle = Object.freeze({ name: branch.name }) as unknown as Tail<any, any, any>;
  tailInternals.set(tailHandle, {
    kind: 'branch',
    ...branch,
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
        throw new Error(`Tail stage "${tail.name}" in pipeline "${name}" must be the final entry in stages`);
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
      const request = normalizeDirectionEdge(rawDecl.request as Record<string, unknown> | undefined, `step "${name}".request`);
      const response = normalizeDirectionEdge(rawDecl.response as Record<string, unknown> | undefined, `step "${name}".response`);
      const shortCircuit = rawDecl.shortCircuit !== undefined
        ? normalizeSpec(rawDecl.shortCircuit as Record<string, unknown>, `step "${name}".shortCircuit`)
        : null;

      const handle = Object.freeze({ name }) as unknown as Step<any, any, any>;
      stepInternals.set(handle, {
        kind: 'step',
        name,
        request,
        response,
        shortCircuit,
        execute: rawDecl.execute as StageExecuteFn,
      });
      return handle;
    },

    branch(rawDecl: Record<string, unknown>): StaticBranch<any, any, any, any> | DynamicBranch<any, any, any, any> {
      const name = rawDecl.name as string;
      const request = normalizeSpec(rawDecl.request as Record<string, unknown> | undefined, `branch "${name}".request`);
      const shortCircuit = rawDecl.shortCircuit !== undefined
        ? normalizeSpec(rawDecl.shortCircuit as Record<string, unknown>, `branch "${name}".shortCircuit`)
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
        edges,
        execute: rawDecl.execute as StageExecuteFn,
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
      const request = normalizeSpec(rawDecl.request as Record<string, unknown> | undefined, `terminal "${name}".request`);
      const response = normalizeSpec(rawDecl.response as Record<string, unknown>, `terminal "${name}".response`);

      const handle = Object.freeze({ name }) as unknown as Tail<any, any, any>;
      tailInternals.set(handle, {
        kind: 'terminal',
        name,
        request,
        response,
        execute: rawDecl.execute as StageExecuteFn,
      });
      return handle;
    },
  }) as unknown as StageFactory<Req, Res, S>;

  const space: Space<Req, Res, S> = {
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

// Declare each Space once as a module-level singleton inside a centralized
// domain `space.ts` module representing a real domain boundary. Stage and
// pipeline variance (`Step<in Req, in Res, in S>`, `Pipeline<in Req, out Res, in S>`)
// supports reuse from centralized domain base Spaces into their domain op
// Spaces; each stage is defined directly on its owning domain Space and
// specialized through ordinary TypeScript interface `extends` so the compiler
// verifies structural compatibility at zero runtime cost.
export const defineSpace = <Req = EmptyRecord, Res = EmptyRecord, S = unknown>(): Space<Req, Res, S> =>
  createSpace<Req, Res, S>();
