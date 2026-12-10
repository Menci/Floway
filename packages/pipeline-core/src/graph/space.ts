import {
  branchInternals,
  getInternal,
  normalizeComposeSpec,
  pipelineInternals,
  stepInternals,
  tailInternals,
} from './ir.ts';
import type { PipelineInternal, StepInternal, TailInternal } from './ir.ts';
import type { RejectOverlap, Space, SpaceStep, SpaceTail } from './types.ts';
import { createPipelineHandle } from '../spec.ts';
import type { EmptyRecord, ExactKeySpec, PickSpec, Pipeline, Simplify } from '../spec.ts';

const buildPipelineDescriptor = (
  name: string,
  rawSpec: { readonly request?: unknown; readonly response?: unknown; readonly stages?: unknown },
): PipelineInternal => {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('compose requires a non-empty pipeline name');
  }
  const request = normalizeComposeSpec(rawSpec.request as Record<string, unknown> | undefined, `pipeline "${name}".request`);
  const response = normalizeComposeSpec(rawSpec.response as Record<string, unknown> | undefined, `pipeline "${name}".response`);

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

const createSpace = <Req, Res, S>(): Space<Req, Res, S> => ({
  extend: <
    ExtraReq extends RejectOverlap<Req, ExtraReq> = EmptyRecord,
    ExtraRes extends RejectOverlap<Res, ExtraRes> = EmptyRecord,
    ExtS extends S = S,
  >(): Space<Simplify<Req & ExtraReq>, Simplify<Res & ExtraRes>, ExtS> =>
    createSpace<Simplify<Req & ExtraReq>, Simplify<Res & ExtraRes>, ExtS>(),

  compose: <
    const ReqSpec extends ExactKeySpec<Req, ReqSpec>,
    const ResSpec extends ExactKeySpec<Res, ResSpec>,
  >(name: string, spec: {
    readonly request: ReqSpec;
    readonly response: ResSpec;
    readonly stages: readonly [...SpaceStep<Req, Res, S>[], SpaceTail<Req, Res, S>];
  }): Pipeline<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S> => {
    const descriptor = buildPipelineDescriptor(name, spec);
    const pipelineHandle = createPipelineHandle<PickSpec<Req, ReqSpec>, PickSpec<Res, ResSpec>, S>(descriptor.name);
    pipelineInternals.set(pipelineHandle, descriptor);
    return pipelineHandle;
  },
});

// Declare each Space once as a module-level singleton inside a centralized
// domain `space.ts` module representing a real pipeline schema. Spaces validate
// stage read/write slices and boundary keys at `compose()` and derive disjoint
// domain extensions through `extend()`, while stages stay independent typed
// key-slice definitions authored via `defineStep`, `defineTerminal`, and
// `defineBranch`.
export const defineSpace = <Req = EmptyRecord, Res = EmptyRecord, S = unknown>(): Space<Req, Res, S> =>
  createSpace<Req, Res, S>();
