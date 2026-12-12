import {
  compiledInternals,
  edgeForTarget,
  EMPTY_CONSUMES,
  EMPTY_SPEC,
  getInternal,
  pipelineInternals,
} from './ir.ts';
import type { NormalizedBranchEdge, PipelineInternal, StepInternal } from './ir.ts';
import { createCompiledPipelineHandle } from '../spec.ts';
import type { CompiledPipeline, NormalizedSpec, Pipeline, SlotPresence } from '../spec.ts';

const presenceLabel = (presence: SlotPresence | undefined): string =>
  presence ?? 'unavailable';

const checkConsumes = (
  state: ReadonlyMap<string, SlotPresence>,
  consumed: ReadonlySet<string>,
  needs: NormalizedSpec,
  consumes: readonly string[],
  label: string,
): void => {
  for (const key of consumes) {
    if (consumed.has(key)) {
      throw new Error(`${label} consumes key "${key}", which was already consumed and not re-provided`);
    }
    if (!state.has(key) && needs.get(key) !== 'optional') {
      throw new Error(`${label} consumes key "${key}", which is unavailable`);
    }
  }
};

const applyConsumeProvide = (
  state: Map<string, SlotPresence>,
  consumed: Set<string>,
  needs: NormalizedSpec,
  consumes: readonly string[],
  provides: NormalizedSpec,
  label: string,
): void => {
  checkConsumes(state, consumed, needs, consumes, label);
  for (const key of consumes) {
    consumed.add(key);
    state.delete(key);
  }
  for (const [key, prov] of provides) {
    consumed.delete(key);
    if (prov === 'required') state.set(key, 'required');
    else if (state.get(key) !== 'required') state.set(key, 'optional');
  }
};

const applyDirectionStep = (
  state: Map<string, SlotPresence>,
  consumed: Set<string>,
  needs: NormalizedSpec,
  provides: NormalizedSpec,
  consumes: readonly string[],
  direction: 'request' | 'response',
  pipelineName: string,
  stageName: string,
  pathContext: string,
): void => {
  for (const [key, need] of needs) {
    if (need === 'required') {
      if (state.get(key) !== 'required') {
        throw new Error(
          `Pipeline "${pipelineName}" stage "${stageName}" requires ${direction} key "${key}"${pathContext}, but it is ${presenceLabel(state.get(key))}`,
        );
      }
    } else if (consumed.has(key)) {
      throw new Error(
        `Pipeline "${pipelineName}" stage "${stageName}" needs optional ${direction} key "${key}"${pathContext}, but it was consumed and not re-provided`,
      );
    }
  }
  applyConsumeProvide(
    state,
    consumed,
    needs,
    consumes,
    provides,
    `Pipeline "${pipelineName}" stage "${stageName}" (${direction}${pathContext})`,
  );
};

const validateUpwardArm = (
  pipelineName: string,
  initialState: ReadonlyMap<string, SlotPresence>,
  initialConsumed: ReadonlySet<string>,
  steps: readonly StepInternal[],
  startIndex: number,
  declaredResponse: NormalizedSpec,
  originLabel: string,
): void => {
  const resState = new Map(initialState);
  const consumed = new Set(initialConsumed);
  for (let i = startIndex; i >= 0; i -= 1) {
    const step = steps[i]!;
    applyDirectionStep(
      resState,
      consumed,
      step.response.needs,
      step.response.provides,
      step.response.consumes,
      'response',
      pipelineName,
      step.name,
      ` on path from ${originLabel}`,
    );
  }
  for (const [key, responsePresence] of declaredResponse) {
    if (responsePresence === 'required' && resState.get(key) !== 'required') {
      throw new Error(
        `Pipeline "${pipelineName}" response path from ${originLabel} does not satisfy required response key "${key}" (got ${presenceLabel(resState.get(key))})`,
      );
    }
  }
  for (const key of resState.keys()) {
    if (!declaredResponse.has(key)) {
      throw new Error(`Pipeline "${pipelineName}" response path from ${originLabel} produces undeclared response key "${key}"`);
    }
  }
};

const validateLocalPipeline = (current: PipelineInternal) => {
  const avail = new Map<string, SlotPresence>(current.request);
  const consumed = new Set<string>();

  for (const step of current.steps) {
    applyDirectionStep(
      avail,
      consumed,
      step.request.needs,
      step.request.provides,
      step.request.consumes,
      'request',
      current.name,
      step.name,
      '',
    );
  }

  if (current.tail.kind === 'branch') {
    applyDirectionStep(avail, consumed, current.tail.request, EMPTY_SPEC, EMPTY_CONSUMES, 'request', current.name, current.tail.name, '');
    const { tail } = current;
    const branchEdges: [string, NormalizedBranchEdge][] = tail.edges.kind === 'named'
      ? [...tail.edges.edges.entries()].map(([k, e]) => [`Pipeline "${current.name}" branch "${tail.name}" (request on edge "${k}")`, e])
      : [[`Pipeline "${current.name}" dynamic branch "${tail.name}" (request)`, tail.edges.edge]];

    for (const [label, edge] of branchEdges) {
      checkConsumes(avail, consumed, tail.request, edge.request.consumes, label);
    }

    if (tail.shortCircuit !== null) {
      validateUpwardArm(
        current.name,
        tail.shortCircuit,
        new Set(),
        current.steps,
        current.steps.length - 1,
        current.response,
        `shortCircuit of branch "${tail.name}"`,
      );
    }
  } else if (current.tail.kind === 'terminal') {
    applyDirectionStep(avail, consumed, current.tail.request, EMPTY_SPEC, EMPTY_CONSUMES, 'request', current.name, current.tail.name, '');
    validateUpwardArm(
      current.name,
      current.tail.response,
      new Set(),
      current.steps,
      current.steps.length - 1,
      current.response,
      `terminal "${current.tail.name}"`,
    );
  }

  for (let i = 0; i < current.steps.length; i += 1) {
    const step = current.steps[i]!;
    if (step.shortCircuit !== null) {
      validateUpwardArm(
        current.name,
        step.shortCircuit,
        new Set(),
        current.steps,
        i - 1,
        current.response,
        `shortCircuit of step "${step.name}"`,
      );
    }
  }

  return { availAtTail: avail, consumedAtTail: consumed };
};

export const compile = <Req, Res, S>(pipeline: Pipeline<Req, Res, S>): CompiledPipeline<Req, Res, S> => {
  const root = getInternal(pipelineInternals, pipeline);
  if (root === undefined) throw new Error('compile expects a Pipeline created by compose');

  const resolvedTargets = new Map<PipelineInternal, Map<string, PipelineInternal>>();
  const visited = new Set<PipelineInternal>([root]);
  const worklist: PipelineInternal[] = [root];

  while (worklist.length > 0) {
    const current = worklist.shift()!;
    const { availAtTail, consumedAtTail } = validateLocalPipeline(current);

    if (current.tail.kind === 'pipeline') {
      const targetPipeline = current.tail.target;
      for (const [key, need] of targetPipeline.request) {
        if (need === 'required' && availAtTail.get(key) !== 'required') {
          throw new Error(
            `Pipeline tail "${targetPipeline.name}" in pipeline "${current.name}" requires request key "${key}", but it is ${presenceLabel(availAtTail.get(key))}`,
          );
        }
      }
      if (!visited.has(targetPipeline)) {
        visited.add(targetPipeline);
        worklist.push(targetPipeline);
      }
      validateUpwardArm(
        current.name,
        targetPipeline.response,
        new Set(),
        current.steps,
        current.steps.length - 1,
        current.response,
        `pipeline tail "${targetPipeline.name}"`,
      );
      continue;
    }

    if (current.tail.kind !== 'branch') continue;

    const { tail } = current;
    const rawTargets = typeof tail.targets === 'function' ? tail.targets() : tail.targets;
    if (rawTargets === undefined || typeof rawTargets !== 'object' || rawTargets === null) {
      throw new Error(`Dynamic branch "${tail.name}" in pipeline "${current.name}" target factory did not return a targets object`);
    }
    const targetMap = new Map<string, PipelineInternal>();
    for (const [targetKey, ref] of Object.entries(rawTargets)) {
      const targetInternal = getInternal(pipelineInternals, typeof ref === 'function' ? ref() : ref);
      if (targetInternal === undefined) {
        throw new Error(`Branch target "${targetKey}" on branch "${tail.name}" in pipeline "${current.name}" did not resolve to a Pipeline`);
      }
      targetMap.set(targetKey, targetInternal);
    }
    if (tail.edges.kind === 'dynamic' && targetMap.size === 0 && tail.shortCircuit === null) {
      throw new Error(
        `Dynamic branch "${tail.name}" in pipeline "${current.name}" has no targets and no shortCircuit declaration`,
      );
    }
    resolvedTargets.set(current, targetMap);

    for (const [targetKey, targetPipeline] of targetMap) {
      const edge = edgeForTarget(tail.edges, targetKey);
      const availAfterEdge = new Map(availAtTail);
      const consumedAfterEdge = new Set(consumedAtTail);
      applyConsumeProvide(
        availAfterEdge,
        consumedAfterEdge,
        tail.request,
        edge.request.consumes,
        edge.request.provides,
        `Pipeline "${current.name}" branch "${tail.name}" (request on target "${targetKey}")`,
      );

      for (const [key, need] of targetPipeline.request) {
        if (need === 'required' && availAfterEdge.get(key) !== 'required') {
          throw new Error(
            `Branch target "${targetKey}" ("${targetPipeline.name}") on branch "${tail.name}" in pipeline "${current.name}" requires request key "${key}", but it is ${presenceLabel(availAfterEdge.get(key))}`,
          );
        }
      }

      if (!visited.has(targetPipeline)) {
        visited.add(targetPipeline);
        worklist.push(targetPipeline);
      }

      const resAfterEdge = new Map(targetPipeline.response);
      const consumedRes = new Set<string>();
      applyDirectionStep(
        resAfterEdge,
        consumedRes,
        edge.response.needs,
        edge.response.provides,
        edge.response.consumes,
        'response',
        current.name,
        tail.name,
        ` on branch target "${targetKey}" ("${targetPipeline.name}")`,
      );
      validateUpwardArm(
        current.name,
        resAfterEdge,
        consumedRes,
        current.steps,
        current.steps.length - 1,
        current.response,
        `branch target "${targetKey}" of branch "${tail.name}"`,
      );
    }
  }

  const compiledHandle = createCompiledPipelineHandle<Req, Res, S>(root.name);
  compiledInternals.set(compiledHandle, { pipeline: root, resolvedTargets });
  return compiledHandle;
};
