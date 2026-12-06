import {
  compiledInternals,
  edgeForTarget,
  EMPTY_CONSUMES,
  EMPTY_SPEC,
  getInternal,
  pipelineInternals,
} from './ir.ts';
import type { NormalizedIntoEdge, PipelineInternal, StageInternal } from './ir.ts';
import { optional, required } from '../spec.ts';
import type { CompiledPipeline, NormalizedSpec, Pipeline, Presence } from '../spec.ts';

const presenceLabel = (presence: Presence | undefined): string =>
  presence === required ? 'required' : presence === optional ? 'optional' : 'unavailable';

const applyConsumeProvide = (
  state: Map<string, Presence>,
  consumed: Set<string> | null,
  consumes: readonly string[],
  provides: NormalizedSpec,
  doubleConsumeLabel?: string,
): void => {
  for (const key of consumes) {
    if (consumed !== null) {
      if (doubleConsumeLabel !== undefined && consumed.has(key)) {
        throw new Error(`${doubleConsumeLabel} consumes key "${key}", which was already consumed and not re-provided`);
      }
      consumed.add(key);
    }
    state.delete(key);
  }
  for (const [key, prov] of provides) {
    consumed?.delete(key);
    if (prov === required) state.set(key, required);
    else if (state.get(key) !== required) state.set(key, optional);
  }
};

const applyDirectionStep = (
  state: Map<string, Presence>,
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
    if (need === required) {
      if (state.get(key) !== required) {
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
    consumes,
    provides,
    `Pipeline "${pipelineName}" stage "${stageName}" (${direction}${pathContext})`,
  );
};

const validateUpwardArm = (
  pipelineName: string,
  initialState: ReadonlyMap<string, Presence>,
  initialConsumed: ReadonlySet<string>,
  stages: readonly StageInternal[],
  startIndex: number,
  declaredExit: NormalizedSpec,
  originLabel: string,
): void => {
  const resState = new Map(initialState);
  const consumed = new Set(initialConsumed);
  for (let i = startIndex; i >= 0; i -= 1) {
    const stage = stages[i]!;
    if (stage.detail.kind !== 'through') continue;
    applyDirectionStep(
      resState,
      consumed,
      stage.detail.response.needs,
      stage.detail.response.provides,
      stage.detail.response.consumes,
      'response',
      pipelineName,
      stage.name,
      ` on path from ${originLabel}`,
    );
  }
  for (const [key, exitPresence] of declaredExit) {
    if (exitPresence === required && resState.get(key) !== required) {
      throw new Error(
        `Pipeline "${pipelineName}" response path from ${originLabel} does not satisfy required exit key "${key}" (got ${presenceLabel(resState.get(key))})`,
      );
    }
  }
  for (const key of resState.keys()) {
    if (!declaredExit.has(key)) {
      throw new Error(`Pipeline "${pipelineName}" response path from ${originLabel} produces undeclared exit key "${key}"`);
    }
  }
};

const checkOpaqueCollision = (
  pipelineName: string,
  needs: NormalizedSpec,
  provides: NormalizedSpec,
  consumes: readonly string[],
  opaque: ReadonlySet<string>,
  stageName: string,
): void => {
  for (const [key, need] of needs) {
    if (need === optional && opaque.has(key)) {
      throw new Error(`Pipeline "${pipelineName}" stage "${stageName}" declares optional request need "${key}", which collides with an opaque outer key`);
    }
  }
  for (const [key, prov] of provides) {
    if (prov === optional && !consumes.includes(key) && opaque.has(key)) {
      throw new Error(
        `Pipeline "${pipelineName}" stage "${stageName}" declares optional request provides "${key}" without consuming it, which collides with an opaque outer key`,
      );
    }
  }
};

const applyOpaqueStep = (opaque: Set<string>, consumes: readonly string[], provides: NormalizedSpec): void => {
  for (const key of consumes) opaque.delete(key);
  for (const [key, prov] of provides) {
    if (prov === required) opaque.delete(key);
  }
};

const validateLocalPipeline = (current: PipelineInternal): NormalizedSpec => {
  const avail = new Map<string, Presence>(current.entry);
  const consumed = new Set<string>();

  for (const stage of current.stages) {
    if (stage.detail.kind !== 'through') continue;
    applyDirectionStep(
      avail,
      consumed,
      stage.needs,
      stage.detail.request.provides,
      stage.detail.request.consumes,
      'request',
      current.name,
      stage.name,
      '',
    );
  }
  applyDirectionStep(avail, consumed, current.tail.needs, EMPTY_SPEC, EMPTY_CONSUMES, 'request', current.name, current.tail.name, '');

  const intoEdges: [string, NormalizedIntoEdge][] = current.tail.detail.kind === 'into-named'
    ? [...current.tail.detail.edges.entries()].map(([k, e]) => [`Pipeline "${current.name}" into tail "${current.tail.name}" edge "${k}"`, e])
    : current.tail.detail.kind === 'into-dynamic'
      ? [[`Pipeline "${current.name}" dynamic into tail "${current.tail.name}"`, current.tail.detail.edge]]
      : [];
  for (const [label, edge] of intoEdges) {
    for (const key of edge.request.consumes) {
      if (consumed.has(key)) {
        throw new Error(`${label} consumes request key "${key}", which was already consumed and not re-provided`);
      }
    }
  }

  if (current.tail.returnSpec !== null) {
    validateUpwardArm(current.name, current.tail.returnSpec, new Set(), current.stages, current.stages.length - 1, current.exit, `tail "${current.tail.name}"`);
  }
  for (let i = 0; i < current.stages.length; i += 1) {
    const stage = current.stages[i]!;
    if (stage.returnSpec !== null) {
      validateUpwardArm(current.name, stage.returnSpec, new Set(), current.stages, i - 1, current.exit, `in-place return of stage "${stage.name}"`);
    }
  }

  return avail;
};

export const compile = <I, O, S>(pipeline: Pipeline<I, O, S>): CompiledPipeline<I, O, S> => {
  const root = getInternal(pipelineInternals, pipeline);
  if (root === undefined) throw new Error('compile expects a Pipeline created by compose');

  const resolvedTargets = new Map<PipelineInternal, Map<string, PipelineInternal>>();
  const reqAvailAtTail = new Map<PipelineInternal, NormalizedSpec>();
  const seenOpaque = new Map<PipelineInternal, Set<string>>([[root, new Set()]]);
  const validatedBoundaries = new Set<PipelineInternal>();
  const worklist: PipelineInternal[] = [root];

  while (worklist.length > 0) {
    const current = worklist.shift()!;

    let availAtTail = reqAvailAtTail.get(current);
    if (availAtTail === undefined) {
      availAtTail = validateLocalPipeline(current);
      reqAvailAtTail.set(current, availAtTail);
    }

    const opaqueAtTail = new Set(seenOpaque.get(current)!);
    for (const stage of current.stages) {
      if (stage.detail.kind !== 'through') continue;
      checkOpaqueCollision(current.name, stage.needs, stage.detail.request.provides, stage.detail.request.consumes, opaqueAtTail, stage.name);
      applyOpaqueStep(opaqueAtTail, stage.detail.request.consumes, stage.detail.request.provides);
    }
    checkOpaqueCollision(current.name, current.tail.needs, EMPTY_SPEC, EMPTY_CONSUMES, opaqueAtTail, current.tail.name);

    const tailDetail = current.tail.detail;
    if (tailDetail.kind !== 'into-named' && tailDetail.kind !== 'into-dynamic') continue;

    let targetMap = resolvedTargets.get(current);
    if (targetMap === undefined) {
      targetMap = new Map<string, PipelineInternal>();
      for (const [targetKey, ref] of Object.entries(current.targets!)) {
        const targetInternal = getInternal(pipelineInternals, typeof ref === 'function' ? ref() : ref);
        if (targetInternal === undefined) {
          throw new Error(`Into target "${targetKey}" on tail "${current.tail.name}" in pipeline "${current.name}" did not resolve to a Pipeline`);
        }
        targetMap.set(targetKey, targetInternal);
      }
      resolvedTargets.set(current, targetMap);
    }

    const needBoundaryValidation = !validatedBoundaries.has(current);
    for (const [targetKey, targetPipeline] of targetMap) {
      const edge = edgeForTarget(tailDetail, targetKey);
      checkOpaqueCollision(current.name, EMPTY_SPEC, edge.request.provides, edge.request.consumes, opaqueAtTail, current.tail.name);

      const edgeOpaque = new Set(opaqueAtTail);
      applyOpaqueStep(edgeOpaque, edge.request.consumes, edge.request.provides);
      const availAfterEdge = new Map(availAtTail);
      applyConsumeProvide(availAfterEdge, null, edge.request.consumes, edge.request.provides);

      for (const [key, need] of targetPipeline.entry) {
        if (need === required) {
          if (availAfterEdge.get(key) !== required) {
            throw new Error(
              `Into target "${targetKey}" ("${targetPipeline.name}") on tail "${current.tail.name}" in pipeline "${current.name}" requires request key "${key}", but it is ${presenceLabel(availAfterEdge.get(key))}`,
            );
          }
        } else if (edgeOpaque.has(key)) {
          throw new Error(
            `Into target "${targetKey}" ("${targetPipeline.name}") on tail "${current.tail.name}" in pipeline "${current.name}" declares optional entry key "${key}", which collides with an opaque outer key`,
          );
        }
      }

      const prevTargetOpaque = seenOpaque.get(targetPipeline);
      const targetOpaque = prevTargetOpaque ?? new Set<string>();
      let changed = prevTargetOpaque === undefined;
      for (const key of [...edgeOpaque, ...availAfterEdge.keys()]) {
        if (!targetPipeline.entry.has(key) && !targetOpaque.has(key)) {
          targetOpaque.add(key);
          changed = true;
        }
      }
      if (prevTargetOpaque === undefined) seenOpaque.set(targetPipeline, targetOpaque);
      if (changed) worklist.push(targetPipeline);

      if (needBoundaryValidation) {
        for (const [key, need] of edge.response.needs) {
          if (need === required && targetPipeline.exit.get(key) !== required) {
            throw new Error(
              `Into target "${targetKey}" ("${targetPipeline.name}") on tail "${current.tail.name}" in pipeline "${current.name}" does not cover required response key "${key}" (got ${presenceLabel(targetPipeline.exit.get(key))})`,
            );
          }
        }
        const resAfterEdge = new Map(targetPipeline.exit);
        const consumedRes = new Set<string>();
        applyConsumeProvide(resAfterEdge, consumedRes, edge.response.consumes, edge.response.provides);
        validateUpwardArm(
          current.name,
          resAfterEdge,
          consumedRes,
          current.stages,
          current.stages.length - 1,
          current.exit,
          `into target "${targetKey}" of tail "${current.tail.name}"`,
        );
      }
    }

    validatedBoundaries.add(current);
  }

  const compiledHandle = Object.freeze({ name: root.name }) as unknown as CompiledPipeline<I, O, S>;
  compiledInternals.set(compiledHandle, { pipeline: root, resolvedTargets });
  return compiledHandle;
};
