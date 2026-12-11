import {
  branchInternals,
  getInternal,
  knownSpaces,
  normalizeComposeSpec,
  pipelineInternals,
  stepInternals,
  tailInternals,
} from './ir.ts';
import type { PipelineInternal, StepInternal, TailInternal } from './ir.ts';
import type {
  DisjointSpaces,
  MergedSpaceReq,
  MergedSpaceRes,
  MergedSpaceServices,
  SpaceComposeTail,
  SpaceStep,
  SpaceTail,
} from './types.ts';
import { createPipelineHandle, createSpaceHandle } from '../spec.ts';
import type { AnySpace, EmptyRecord, ExactKeySpec, PickSpec, Pipeline, Space } from '../spec.ts';

const validateSpaces = (name: string, rawSpaces: unknown): void => {
  if (!Array.isArray(rawSpaces) || rawSpaces.length === 0) {
    throw new Error(`Pipeline "${name}" spaces must be a non-empty array of Space tokens`);
  }
  const seen = new Set<object>();
  for (let i = 0; i < rawSpaces.length; i += 1) {
    const space: unknown = rawSpaces[i];
    if (typeof space !== 'object' || space === null || !knownSpaces.has(space)) {
      throw new Error(`Pipeline "${name}" spaces[${i}] is not a valid Space created by defineSpace`);
    }
    if (seen.has(space)) {
      throw new Error(`Pipeline "${name}" passes the same Space more than once in spaces`);
    }
    seen.add(space);
  }
};

const buildPipelineDescriptor = (
  rawSpec: {
    readonly name?: unknown;
    readonly spaces?: unknown;
    readonly request?: unknown;
    readonly response?: unknown;
    readonly stages?: unknown;
  },
): PipelineInternal => {
  const name = rawSpec.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('compose requires a non-empty pipeline name');
  }
  validateSpaces(name, rawSpec.spaces);
  const request = normalizeComposeSpec(rawSpec.request as Record<string, unknown> | undefined, `pipeline "${name}".request`);
  const response = normalizeComposeSpec(rawSpec.response as Record<string, unknown> | undefined, `pipeline "${name}".response`);

  const rawStages = rawSpec.stages;
  if (!Array.isArray(rawStages) || rawStages.length === 0) {
    throw new Error(`Pipeline "${name}" stages must be a non-empty array ending with a terminal, bound branch, or pipeline`);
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
      const subPipeline = getInternal(pipelineInternals, rawStage);
      if (subPipeline !== undefined) {
        throw new Error(`Pipeline "${subPipeline.name}" in pipeline "${name}" must be the final entry in stages`);
      }
      throw new Error(`Pipeline "${name}" stages[${i}] is not a valid step stage`);
    }
    steps.push(step);
  }

  const rawLast = rawStages[rawStages.length - 1];
  let tail: TailInternal | undefined = getInternal(tailInternals, rawLast);
  if (tail === undefined) {
    const subPipeline = getInternal(pipelineInternals, rawLast);
    if (subPipeline !== undefined) {
      tail = { kind: 'pipeline', name: subPipeline.name, target: subPipeline };
    } else {
      const branch = getInternal(branchInternals, rawLast);
      if (branch !== undefined) {
        throw new Error(`Branch "${branch.name}" in pipeline "${name}" must be bound with .to(targets)`);
      }
      const step = getInternal(stepInternals, rawLast);
      if (step !== undefined) {
        throw new Error(`Final stage "${step.name}" in pipeline "${name}" must be a terminal, bound branch, or pipeline`);
      }
      throw new Error(`Pipeline "${name}" final stage must be a valid terminal, bound branch, or pipeline`);
    }
  }

  return { name, request, response, steps: Object.freeze(steps), tail };
};

// Declare each Space once as a module-level singleton inside a centralized
// domain `space.ts` module representing an orthogonal vocabulary of keys.
// `compose()` combines disjoint Spaces into one closed dictionary that
// validates stage slices and boundary contracts, while stages stay standalone
// slice-typed definitions authored via `defineStep`, `defineTerminal`, and
// `defineBranch`.
export const defineSpace = <Req = EmptyRecord, Res = EmptyRecord, S = unknown>(): Space<Req, Res, S> => {
  const handle = createSpaceHandle<Req, Res, S>();
  knownSpaces.add(handle);
  return handle;
};

export const compose = <
  const Spaces extends readonly [AnySpace, ...AnySpace[]],
  const ReqSpec extends ExactKeySpec<MergedSpaceReq<NoInfer<Spaces>>, ReqSpec>,
  const ResSpec extends ExactKeySpec<MergedSpaceRes<NoInfer<Spaces>>, ResSpec>,
  TailArg = SpaceTail<
    MergedSpaceReq<NoInfer<Spaces>>,
    MergedSpaceRes<NoInfer<Spaces>>,
    MergedSpaceServices<NoInfer<Spaces>>
  >,
>(spec: {
  readonly name: string;
  readonly spaces: Spaces & DisjointSpaces<NoInfer<Spaces>>;
  readonly request: ReqSpec;
  readonly response: ResSpec;
  readonly stages: readonly [
    ...SpaceStep<
      MergedSpaceReq<NoInfer<Spaces>>,
      MergedSpaceRes<NoInfer<Spaces>>,
      MergedSpaceServices<NoInfer<Spaces>>
    >[],
    TailArg & SpaceComposeTail<
      MergedSpaceReq<NoInfer<Spaces>>,
      MergedSpaceRes<NoInfer<Spaces>>,
      MergedSpaceServices<NoInfer<Spaces>>,
      NoInfer<TailArg>
    >,
  ];
}): Pipeline<
  PickSpec<MergedSpaceReq<NoInfer<Spaces>>, ReqSpec>,
  PickSpec<MergedSpaceRes<NoInfer<Spaces>>, ResSpec>,
  MergedSpaceServices<NoInfer<Spaces>>
> => {
  const descriptor = buildPipelineDescriptor(spec);
  const pipelineHandle = createPipelineHandle<
    PickSpec<MergedSpaceReq<NoInfer<Spaces>>, ReqSpec>,
    PickSpec<MergedSpaceRes<NoInfer<Spaces>>, ResSpec>,
    MergedSpaceServices<NoInfer<Spaces>>
  >(descriptor.name);
  pipelineInternals.set(pipelineHandle, descriptor);
  return pipelineHandle;
};
