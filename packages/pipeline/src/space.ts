import { isPlainRecord } from './mode.ts';
import {
  DYNAMIC_INTO_BRAND,
  entryInternals,
  optional,
  pipelineInternals,
  required,
  spaceInternals,
  stageInternals,
} from './types.ts';
import type {
  DynamicIntoMarker,
  EmptyRecord,
  Entry,
  ExtractorMap,
  FactSpace,
  FactSpaceInternal,
  FactSpaceOptions,
  NormalizedDirectionEdge,
  NormalizedIntoEdge,
  NormalizedSpec,
  Pipeline,
  PipelineInternal,
  Presence,
  RawExtractor,
  RawTargetRef,
  Stage,
  StageInternal,
  StageInternalKind,
} from './types.ts';

const EMPTY_SPEC: NormalizedSpec = new Map<string, Presence>();
const EMPTY_CONSUMES: readonly string[] = Object.freeze([]);
const EMPTY_EXTRACTORS: ExtractorMap = new Map<string, RawExtractor>();

const presenceLabel = (presence: Presence | undefined): string =>
  presence === required ? 'required' : presence === optional ? 'optional' : 'unavailable';

const normalizeSpec = (raw: unknown, context: string): NormalizedSpec => {
  if (raw === undefined) return EMPTY_SPEC;
  if (!isPlainRecord(raw)) throw new Error(`Expected a plain key spec object for ${context}`);
  const map = new Map<string, Presence>();
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value !== required && value !== optional) {
      throw new Error(`Invalid presence marker for key "${key}" in ${context}`);
    }
    map.set(key, value);
  }
  return map;
};

const normalizeConsumes = (raw: unknown, context: string): readonly string[] => {
  if (raw === undefined) return EMPTY_CONSUMES;
  if (!Array.isArray(raw)) throw new Error(`Expected a consumes key array for ${context}`);
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`Expected string key name in consumes for ${context}`);
    if (!seen.has(item)) {
      seen.add(item);
      keys.push(item);
    }
  }
  return Object.freeze(keys);
};

const normalizeDirectionEdge = (raw: unknown, context: string): NormalizedDirectionEdge => {
  if (raw === undefined) return { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES };
  if (!isPlainRecord(raw)) throw new Error(`Expected a plain direction object for ${context}`);
  return {
    needs: normalizeSpec(raw.needs, `${context}.needs`),
    provides: normalizeSpec(raw.provides, `${context}.provides`),
    consumes: normalizeConsumes(raw.consumes, `${context}.consumes`),
  };
};

const normalizeIntoEdge = (raw: unknown, context: string): NormalizedIntoEdge => {
  if (!isPlainRecord(raw)) throw new Error(`Expected a plain edge object for ${context}`);
  let targetSpace: FactSpaceInternal | null = null;
  if (raw.target !== undefined) {
    const internal = typeof raw.target === 'object' && raw.target !== null ? spaceInternals.get(raw.target) : undefined;
    if (internal === undefined) throw new Error(`Invalid target fact space in ${context}`);
    targetSpace = internal;
  }

  let provides = EMPTY_SPEC;
  let consumes = EMPTY_CONSUMES;
  if (raw.request !== undefined) {
    if (!isPlainRecord(raw.request)) throw new Error(`Expected a plain request object for ${context}.request`);
    if (raw.request.needs !== undefined) {
      throw new Error(`Into edge "${context}" must declare request needs at top-level request.needs, not on the edge`);
    }
    provides = normalizeSpec(raw.request.provides, `${context}.request.provides`);
    consumes = normalizeConsumes(raw.request.consumes, `${context}.request.consumes`);
  }

  return {
    targetSpace,
    request: { provides, consumes },
    response: normalizeDirectionEdge(raw.response, `${context}.response`),
  };
};

const normalizeExtractors = (parent: ExtractorMap, overrides: Record<string, unknown> | undefined): ExtractorMap => {
  if (overrides === undefined) return parent;
  const merged = new Map<string, RawExtractor>(parent);
  for (const key of Object.keys(overrides)) {
    const fn = overrides[key];
    if (fn === undefined) continue;
    if (typeof fn !== 'function') throw new Error(`HandleExtractor for key "${key}" must be a function`);
    merged.set(key, fn as RawExtractor);
  }
  return merged;
};

const applyConsumeProvide = (
  state: Map<string, Presence>,
  consumed: Set<string> | null,
  consumes: readonly string[],
  provides: NormalizedSpec,
  rejectDoubleConsumeLabel?: string,
): void => {
  for (const key of consumes) {
    if (consumed !== null) {
      if (rejectDoubleConsumeLabel !== undefined && consumed.has(key)) {
        throw new Error(`${rejectDoubleConsumeLabel} consumes key "${key}", which was already consumed and not re-provided`);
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
  edge: NormalizedDirectionEdge,
  direction: 'request' | 'response',
  stageName: string,
  pathContext: string,
): void => {
  for (const [key, need] of edge.needs) {
    if (need === required) {
      if (state.get(key) !== required) {
        throw new Error(
          `Stage "${stageName}" requires ${direction} key "${key}"${pathContext}, but it is ${presenceLabel(state.get(key))}`,
        );
      }
    } else if (consumed.has(key)) {
      throw new Error(
        `Stage "${stageName}" needs optional ${direction} key "${key}"${pathContext}, but it was consumed and not re-provided`,
      );
    }
  }

  applyConsumeProvide(state, consumed, edge.consumes, edge.provides, `Stage "${stageName}" (${direction}${pathContext})`);
};

const applyOpaqueStep = (opaque: Set<string>, consumes: readonly string[], provides: NormalizedSpec): void => {
  for (const key of consumes) opaque.delete(key);
  for (const [key, prov] of provides) {
    if (prov === required) opaque.delete(key);
  }
};

const checkOpaqueOptionalNeeds = (needs: NormalizedSpec, opaque: ReadonlySet<string>, stageName: string): void => {
  for (const [key, need] of needs) {
    if (need === optional && opaque.has(key)) {
      throw new Error(`Stage "${stageName}" declares optional request need "${key}", which collides with an opaque outer key`);
    }
  }
};

const flowResponseUpward = (
  initialState: ReadonlyMap<string, Presence>,
  initialConsumed: ReadonlySet<string>,
  stages: readonly StageInternal[],
  startIndex: number,
  originLabel: string,
): Map<string, Presence> => {
  const resState = new Map(initialState);
  const consumed = new Set(initialConsumed);
  for (let i = startIndex; i >= 0; i -= 1) {
    const stage = stages[i]!;
    if (stage.detail.kind !== 'through') continue;
    applyDirectionStep(resState, consumed, stage.detail.response, 'response', stage.name, ` on path from ${originLabel}`);
  }
  return resState;
};

const validateArmAgainstExit = (
  armRes: ReadonlyMap<string, Presence>,
  declaredExit: NormalizedSpec,
  originLabel: string,
): void => {
  for (const [key, exitPresence] of declaredExit) {
    if (exitPresence === required && armRes.get(key) !== required) {
      throw new Error(
        `Response path from ${originLabel} does not satisfy required exit key "${key}" (got ${presenceLabel(armRes.get(key))})`,
      );
    }
  }
  for (const key of armRes.keys()) {
    if (!declaredExit.has(key)) {
      throw new Error(`Response path from ${originLabel} produces undeclared exit key "${key}"`);
    }
  }
};

const validateCompose = (space: FactSpaceInternal, rawSpec: Record<string, unknown>): PipelineInternal => {
  const entry = normalizeSpec(rawSpec.entry, 'compose.entry');
  const exit = normalizeSpec(rawSpec.exit, 'compose.exit');

  const rawStages = rawSpec.stages ?? [];
  if (!Array.isArray(rawStages)) throw new Error('compose.stages must be an array');
  const stages: StageInternal[] = [];
  for (const rawStage of rawStages) {
    const internal = typeof rawStage === 'object' && rawStage !== null ? stageInternals.get(rawStage) : undefined;
    if (internal === undefined) throw new Error('compose.stages contains an invalid stage');
    if (internal.detail.kind !== 'through') throw new Error(`Stage "${internal.name}" in compose.stages must be a through stage`);
    stages.push(internal);
  }

  const ending = typeof rawSpec.ending === 'object' && rawSpec.ending !== null ? stageInternals.get(rawSpec.ending) : undefined;
  if (ending === undefined) throw new Error('compose.ending must be a valid stage');
  if (ending.detail.kind === 'through') throw new Error(`Stage "${ending.name}" in compose.ending cannot be a through stage`);

  let targets: Readonly<Record<string, RawTargetRef>> | null = null;
  if (ending.detail.kind === 'terminal') {
    if (rawSpec.targets !== undefined) {
      throw new Error(`Terminal pipeline ending with "${ending.name}" must not declare targets`);
    }
  } else {
    if (!isPlainRecord(rawSpec.targets)) {
      throw new Error(`Pipeline ending with into stage "${ending.name}" must provide a targets map`);
    }
    const targetMap: Record<string, RawTargetRef> = {};
    const targetKeys = Object.keys(rawSpec.targets);
    if (ending.detail.kind === 'into-named') {
      for (const edgeKey of ending.detail.edges.keys()) {
        if (!Object.hasOwn(rawSpec.targets, edgeKey)) {
          throw new Error(`Missing compose target for into edge "${edgeKey}" on stage "${ending.name}"`);
        }
      }
      for (const targetKey of targetKeys) {
        if (!ending.detail.edges.has(targetKey)) {
          throw new Error(`Unexpected compose target "${targetKey}" not declared on into stage "${ending.name}"`);
        }
      }
    }
    for (const targetKey of targetKeys) {
      const ref = rawSpec.targets[targetKey];
      const isDirect = typeof ref === 'object' && ref !== null && pipelineInternals.has(ref);
      if (!isDirect && typeof ref !== 'function') {
        throw new Error(`Compose target "${targetKey}" must be a Pipeline or a thunk returning a Pipeline`);
      }
      targetMap[targetKey] = ref as RawTargetRef;
    }
    targets = Object.freeze(targetMap);
  }

  // Forward request pass: availability and consumption order.
  const avail = new Map<string, Presence>(entry);
  const consumed = new Set<string>();
  for (const stage of stages) {
    if (stage.detail.kind !== 'through') continue;
    applyDirectionStep(avail, consumed, stage.detail.request, 'request', stage.name, '');
  }
  applyDirectionStep(
    avail,
    consumed,
    { needs: ending.requestNeeds, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES },
    'request',
    ending.name,
    '',
  );

  const checkEdgeConsumes = (edge: NormalizedIntoEdge, label: string): void => {
    for (const key of edge.request.consumes) {
      if (consumed.has(key)) {
        throw new Error(`${label} consumes request key "${key}", which was already consumed and not re-provided`);
      }
    }
  };
  if (ending.detail.kind === 'into-named') {
    for (const [edgeName, edge] of ending.detail.edges) {
      checkEdgeConsumes(edge, `Into stage "${ending.name}" edge "${edgeName}"`);
    }
  } else if (ending.detail.kind === 'into-dynamic') {
    checkEdgeConsumes(ending.detail.edge, `Dynamic into stage "${ending.name}"`);
  }

  // Upward response pass for all local `return` arms.
  if (ending.returnSpec !== null) {
    const arm = flowResponseUpward(ending.returnSpec, new Set(), stages, stages.length - 1, `ending "${ending.name}"`);
    validateArmAgainstExit(arm, exit, `ending "${ending.name}"`);
  }
  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    if (stage.returnSpec !== null) {
      const arm = flowResponseUpward(stage.returnSpec, new Set(), stages, i - 1, `in-place return of stage "${stage.name}"`);
      validateArmAgainstExit(arm, exit, `in-place return of stage "${stage.name}"`);
    }
  }

  return {
    space,
    entry,
    exit,
    stages: Object.freeze(stages),
    ending,
    targets,
    reqAvailAtEnding: avail,
  };
};

const createFactSpace = <Rq, Rs, S>(internal: FactSpaceInternal): FactSpace<Rq, Rs, S> => {
  const space: FactSpace<Rq, Rs, S> = {
    extend(options?: FactSpaceOptions<any, any>) {
      return createFactSpace({
        requestExtractors: normalizeExtractors(internal.requestExtractors, options?.request as Record<string, unknown> | undefined),
        responseExtractors: normalizeExtractors(internal.responseExtractors, options?.response as Record<string, unknown> | undefined),
      });
    },

    defineStage(rawDecl: Record<string, unknown>): Stage<any, any, any, any> {
      if (!isPlainRecord(rawDecl)) throw new Error('defineStage expects a plain declaration object');
      const { name, execute } = rawDecl;
      if (typeof name !== 'string' || name.length === 0) throw new Error('Stage name must be a non-empty string');
      if (typeof execute !== 'function') throw new Error(`Stage "${name}" must provide an execute function`);

      const hasThrough = rawDecl.through !== undefined;
      const hasInto = rawDecl.into !== undefined;
      if (hasThrough && hasInto) throw new Error(`Stage "${name}" cannot declare both through and into`);

      const returnSpec = rawDecl.return !== undefined ? normalizeSpec(rawDecl.return, `stage "${name}".return`) : null;
      let requestNeeds: NormalizedSpec = EMPTY_SPEC;
      let detail: StageInternalKind;

      if (hasThrough) {
        if (rawDecl.request !== undefined) throw new Error(`Through stage "${name}" must declare request inside through.request`);
        if (!isPlainRecord(rawDecl.through)) throw new Error(`Stage "${name}".through must be a plain object`);
        const request = normalizeDirectionEdge(rawDecl.through.request, `stage "${name}".through.request`);
        const response = normalizeDirectionEdge(rawDecl.through.response, `stage "${name}".through.response`);
        requestNeeds = request.needs;
        detail = { kind: 'through', request, response };
      } else if (hasInto) {
        if (rawDecl.request !== undefined) {
          if (!isPlainRecord(rawDecl.request)) throw new Error(`Stage "${name}".request must be a plain object`);
          requestNeeds = normalizeSpec(rawDecl.request.needs, `stage "${name}".request.needs`);
        }
        const rawInto = rawDecl.into;
        if (typeof rawInto === 'object' && rawInto !== null && DYNAMIC_INTO_BRAND in rawInto) {
          const edge = normalizeIntoEdge((rawInto as DynamicIntoMarker<unknown>).edge, `stage "${name}".into(dynamic)`);
          detail = { kind: 'into-dynamic', edge };
        } else {
          if (!isPlainRecord(rawInto)) throw new Error(`Stage "${name}".into must be a plain named map or dynamic(edge)`);
          const edgeNames = Object.keys(rawInto);
          if (edgeNames.length === 0) throw new Error(`Named into stage "${name}" must declare at least one edge`);
          const edges = new Map<string, NormalizedIntoEdge>();
          for (const edgeName of edgeNames) {
            edges.set(edgeName, normalizeIntoEdge(rawInto[edgeName], `stage "${name}".into.${edgeName}`));
          }
          detail = { kind: 'into-named', edges };
        }
      } else {
        if (returnSpec === null) throw new Error(`Terminal stage "${name}" must declare a return spec`);
        if (rawDecl.request !== undefined) {
          if (!isPlainRecord(rawDecl.request)) throw new Error(`Stage "${name}".request must be a plain object`);
          requestNeeds = normalizeSpec(rawDecl.request.needs, `stage "${name}".request.needs`);
        }
        detail = { kind: 'terminal' };
      }

      const stageHandle = Object.freeze({ name }) as unknown as Stage<any, any, any, any>;
      stageInternals.set(stageHandle, {
        name,
        requestNeeds,
        returnSpec,
        detail,
        execute: execute as StageInternal['execute'],
      });
      return stageHandle;
    },

    compose(rawSpec: Record<string, unknown>): Pipeline<any, any, any> {
      if (!isPlainRecord(rawSpec)) throw new Error('compose expects a plain pipeline specification object');
      const pipelineHandle = Object.freeze({}) as unknown as Pipeline<any, any, any>;
      pipelineInternals.set(pipelineHandle, validateCompose(internal, rawSpec));
      return pipelineHandle;
    },
  } as FactSpace<Rq, Rs, S>;

  spaceInternals.set(space, internal);
  return space;
};

export const defineFacts = <Rq = EmptyRecord, Rs = EmptyRecord, S = unknown>(
  options?: FactSpaceOptions<Rq, Rs>,
): FactSpace<Rq, Rs, S> => createFactSpace<Rq, Rs, S>({
  requestExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.request as Record<string, unknown> | undefined),
  responseExtractors: normalizeExtractors(EMPTY_EXTRACTORS, options?.response as Record<string, unknown> | undefined),
});

export const asEntry = <I, O, S>(pipeline: Pipeline<I, O, S>): Entry<I, O, S> => {
  const root = typeof pipeline === 'object' && pipeline !== null ? pipelineInternals.get(pipeline) : undefined;
  if (root === undefined) throw new Error('asEntry expects a Pipeline created by compose');

  const resolvedTargets = new Map<PipelineInternal, Map<string, PipelineInternal>>();
  const seenOpaque = new Map<PipelineInternal, Set<string>>([[root, new Set()]]);
  const validatedBoundaries = new Set<PipelineInternal>();
  const worklist: PipelineInternal[] = [root];

  while (worklist.length > 0) {
    const current = worklist.shift()!;

    // Propagate opaqueOuterKeys through stages and reject optional reads of opaque outer keys.
    const opaqueAtEnding = new Set(seenOpaque.get(current)!);
    for (const stage of current.stages) {
      if (stage.detail.kind !== 'through') continue;
      checkOpaqueOptionalNeeds(stage.detail.request.needs, opaqueAtEnding, stage.name);
      applyOpaqueStep(opaqueAtEnding, stage.detail.request.consumes, stage.detail.request.provides);
    }
    checkOpaqueOptionalNeeds(current.ending.requestNeeds, opaqueAtEnding, current.ending.name);

    const endingDetail = current.ending.detail;
    if (endingDetail.kind === 'terminal' || endingDetail.kind === 'through') continue;

    let targetMap = resolvedTargets.get(current);
    if (targetMap === undefined) {
      targetMap = new Map<string, PipelineInternal>();
      for (const [targetKey, ref] of Object.entries(current.targets!)) {
        const resolved = typeof ref === 'function' ? ref() : ref;
        const targetInternal = typeof resolved === 'object' && resolved !== null ? pipelineInternals.get(resolved) : undefined;
        if (targetInternal === undefined) {
          throw new Error(`Into target "${targetKey}" on stage "${current.ending.name}" did not resolve to a Pipeline`);
        }
        targetMap.set(targetKey, targetInternal);
      }
      resolvedTargets.set(current, targetMap);
    }

    const needBoundaryValidation = !validatedBoundaries.has(current);
    for (const [targetKey, targetPipeline] of targetMap) {
      const edge = endingDetail.kind === 'into-named' ? endingDetail.edges.get(targetKey)! : endingDetail.edge;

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

      const nextOpaque = new Set<string>();
      for (const key of edgeOpaque) {
        if (!targetPipeline.entry.has(key)) nextOpaque.add(key);
      }
      for (const key of availAfterEdge.keys()) {
        if (!targetPipeline.entry.has(key)) nextOpaque.add(key);
      }

      const prevTargetOpaque = seenOpaque.get(targetPipeline);
      if (prevTargetOpaque === undefined) {
        seenOpaque.set(targetPipeline, nextOpaque);
        worklist.push(targetPipeline);
      } else {
        let grew = false;
        for (const key of nextOpaque) {
          if (!prevTargetOpaque.has(key)) {
            prevTargetOpaque.add(key);
            grew = true;
          }
        }
        if (grew) worklist.push(targetPipeline);
      }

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

        const armRes = flowResponseUpward(
          resAfterEdge,
          consumedRes,
          current.stages,
          current.stages.length - 1,
          `into target "${targetKey}" of stage "${current.ending.name}"`,
        );
        validateArmAgainstExit(armRes, current.exit, `into target "${targetKey}" of stage "${current.ending.name}"`);
      }
    }

    validatedBoundaries.add(current);
  }

  const entryHandle = Object.freeze({}) as unknown as Entry<I, O, S>;
  entryInternals.set(entryHandle, { pipeline: root, resolvedTargets });
  return entryHandle;
};
