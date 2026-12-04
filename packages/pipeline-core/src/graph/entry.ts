import { applyConsumeProvide, presenceLabel, validateUpwardArm } from './compose.ts';
import {
  edgeForTarget,
  EMPTY_CONSUMES,
  EMPTY_SPEC,
  entryInternals,
  getInternal,
  pipelineInternals,
} from './ir.ts';
import type { PipelineInternal } from './ir.ts';
import { optional, required } from '../spec.ts';
import type { Entry, NormalizedSpec, Pipeline } from '../spec.ts';

const checkOpaqueCollision = (
  needs: NormalizedSpec,
  provides: NormalizedSpec,
  consumes: readonly string[],
  opaque: ReadonlySet<string>,
  stageName: string,
): void => {
  for (const [key, need] of needs) {
    if (need === optional && opaque.has(key)) {
      throw new Error(`Stage "${stageName}" declares optional request need "${key}", which collides with an opaque outer key`);
    }
  }
  for (const [key, prov] of provides) {
    if (prov === optional && !consumes.includes(key) && opaque.has(key)) {
      throw new Error(
        `Stage "${stageName}" declares optional request provides "${key}" without consuming it, which collides with an opaque outer key`,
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

export const asEntry = <I, O, S>(pipeline: Pipeline<I, O, S>): Entry<I, O, S> => {
  const root = getInternal(pipelineInternals, pipeline);
  if (root === undefined) throw new Error('asEntry expects a Pipeline created by compose');

  const resolvedTargets = new Map<PipelineInternal, Map<string, PipelineInternal>>();
  const seenOpaque = new Map<PipelineInternal, Set<string>>([[root, new Set()]]);
  const validatedBoundaries = new Set<PipelineInternal>();
  const worklist: PipelineInternal[] = [root];

  while (worklist.length > 0) {
    const current = worklist.shift()!;

    const opaqueAtEnding = new Set(seenOpaque.get(current)!);
    for (const stage of current.stages) {
      if (stage.detail.kind !== 'through') continue;
      checkOpaqueCollision(stage.detail.request.needs, stage.detail.request.provides, stage.detail.request.consumes, opaqueAtEnding, stage.name);
      applyOpaqueStep(opaqueAtEnding, stage.detail.request.consumes, stage.detail.request.provides);
    }
    checkOpaqueCollision(current.ending.requestNeeds, EMPTY_SPEC, EMPTY_CONSUMES, opaqueAtEnding, current.ending.name);

    const endingDetail = current.ending.detail;
    if (endingDetail.kind !== 'into-named' && endingDetail.kind !== 'into-dynamic') continue;

    let targetMap = resolvedTargets.get(current);
    if (targetMap === undefined) {
      targetMap = new Map<string, PipelineInternal>();
      for (const [targetKey, ref] of Object.entries(current.targets!)) {
        const targetInternal = getInternal(pipelineInternals, typeof ref === 'function' ? ref() : ref);
        if (targetInternal === undefined) {
          throw new Error(`Into target "${targetKey}" on stage "${current.ending.name}" did not resolve to a Pipeline`);
        }
        targetMap.set(targetKey, targetInternal);
      }
      resolvedTargets.set(current, targetMap);
    }

    const needBoundaryValidation = !validatedBoundaries.has(current);
    for (const [targetKey, targetPipeline] of targetMap) {
      const edge = edgeForTarget(endingDetail, targetKey);
      checkOpaqueCollision(EMPTY_SPEC, edge.request.provides, edge.request.consumes, opaqueAtEnding, current.ending.name);

      const edgeOpaque = new Set(opaqueAtEnding);
      applyOpaqueStep(edgeOpaque, edge.request.consumes, edge.request.provides);
      const availAfterEdge = new Map(current.reqAvailAtEnding);
      applyConsumeProvide(availAfterEdge, null, edge.request.consumes, edge.request.provides);

      for (const [key, need] of targetPipeline.entry) {
        if (need === required) {
          if (availAfterEdge.get(key) !== required) {
            throw new Error(
              `Into target "${targetKey}" on stage "${current.ending.name}" requires request key "${key}", but it is ${presenceLabel(availAfterEdge.get(key))}`,
            );
          }
        } else if (edgeOpaque.has(key)) {
          throw new Error(
            `Into target "${targetKey}" on stage "${current.ending.name}" declares optional entry key "${key}", which collides with an opaque outer key`,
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
              `Into target "${targetKey}" on stage "${current.ending.name}" does not cover required response key "${key}" (got ${presenceLabel(targetPipeline.exit.get(key))})`,
            );
          }
        }
        const resAfterEdge = new Map(targetPipeline.exit);
        const consumedRes = new Set<string>();
        applyConsumeProvide(resAfterEdge, consumedRes, edge.response.consumes, edge.response.provides);
        validateUpwardArm(
          resAfterEdge,
          consumedRes,
          current.stages,
          current.stages.length - 1,
          current.exit,
          `into target "${targetKey}" of stage "${current.ending.name}"`,
        );
      }
    }

    validatedBoundaries.add(current);
  }

  const entryHandle = Object.freeze({}) as unknown as Entry<I, O, S>;
  entryInternals.set(entryHandle, { pipeline: root, resolvedTargets });
  return entryHandle;
};
