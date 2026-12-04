import {
  DYNAMIC_INTO_BRAND,
  edgeForTarget,
  EMPTY_CONSUMES,
  EMPTY_EXTRACTORS,
  EMPTY_SPEC,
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

const presenceLabel = (presence: Presence | undefined): string =>
  presence === required ? 'required' : presence === optional ? 'optional' : 'unavailable';

const getInternal = <T>(map: WeakMap<object, T>, handle: unknown): T | undefined =>
  typeof handle === 'object' && handle !== null ? map.get(handle) : undefined;

const normalizeSpec = (raw: Record<string, unknown> | undefined, context: string): NormalizedSpec => {
  if (raw === undefined) return EMPTY_SPEC;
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

const normalizeConsumes = (raw: readonly string[] | undefined): readonly string[] =>
  raw === undefined || raw.length === 0 ? EMPTY_CONSUMES : Object.freeze([...new Set(raw)]);

const normalizeDirectionEdge = (raw: Record<string, unknown> | undefined, context: string): NormalizedDirectionEdge =>
  raw === undefined
    ? { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }
    : {
        needs: normalizeSpec(raw.needs as Record<string, unknown> | undefined, `${context}.needs`),
        provides: normalizeSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
        consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
      };

const normalizeIntoEdge = (raw: Record<string, unknown>, context: string): NormalizedIntoEdge => {
  let targetSpace: FactSpaceInternal | null = null;
  if (raw.target !== undefined) {
    targetSpace = getInternal(spaceInternals, raw.target) ?? null;
    if (targetSpace === null) throw new Error(`Invalid target fact space in ${context}`);
  }
  const rawReq = raw.request as Record<string, unknown> | undefined;
  if (rawReq?.needs !== undefined) {
    throw new Error(`Into edge "${context}" must declare request needs at top-level request.needs, not on the edge`);
  }
  const req = normalizeDirectionEdge(rawReq, `${context}.request`);
  return {
    targetSpace,
    request: { provides: req.provides, consumes: req.consumes },
    response: normalizeDirectionEdge(raw.response as Record<string, unknown> | undefined, `${context}.response`),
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

const validateUpwardArm = (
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
    applyDirectionStep(resState, consumed, stage.detail.response, 'response', stage.name, ` on path from ${originLabel}`);
  }
  for (const [key, exitPresence] of declaredExit) {
    if (exitPresence === required && resState.get(key) !== required) {
      throw new Error(
        `Response path from ${originLabel} does not satisfy required exit key "${key}" (got ${presenceLabel(resState.get(key))})`,
      );
    }
  }
  for (const key of resState.keys()) {
    if (!declaredExit.has(key)) {
      throw new Error(`Response path from ${originLabel} produces undeclared exit key "${key}"`);
    }
  }
};

const validateCompose = (space: FactSpaceInternal, rawSpec: Record<string, unknown>): PipelineInternal => {
  const entry = normalizeSpec(rawSpec.entry as Record<string, unknown> | undefined, 'compose.entry');
  const exit = normalizeSpec(rawSpec.exit as Record<string, unknown> | undefined, 'compose.exit');

  const stages: StageInternal[] = [];
  for (const rawStage of (rawSpec.stages as readonly unknown[] | undefined) ?? []) {
    const internal = getInternal(stageInternals, rawStage);
    if (internal === undefined) throw new Error('compose.stages contains an invalid stage');
    if (internal.detail.kind !== 'through') throw new Error(`Stage "${internal.name}" in compose.stages must be a through stage`);
    stages.push(internal);
  }

  const ending = getInternal(stageInternals, rawSpec.ending);
  if (ending === undefined) throw new Error('compose.ending must be a valid stage');
  if (ending.detail.kind === 'through') throw new Error(`Stage "${ending.name}" in compose.ending cannot be a through stage`);

  let targets: Readonly<Record<string, RawTargetRef>> | null = null;
  if (ending.detail.kind === 'terminal') {
    if (rawSpec.targets !== undefined) {
      throw new Error(`Terminal pipeline ending with "${ending.name}" must not declare targets`);
    }
  } else {
    const rawTargets = rawSpec.targets as Record<string, unknown> | undefined;
    if (rawTargets === undefined || typeof rawTargets !== 'object' || rawTargets === null) {
      throw new Error(`Pipeline ending with into stage "${ending.name}" must provide a targets map`);
    }
    const targetKeys = Object.keys(rawTargets);
    if (ending.detail.kind === 'into-named') {
      for (const edgeKey of ending.detail.edges.keys()) {
        if (!Object.hasOwn(rawTargets, edgeKey)) {
          throw new Error(`Missing compose target for into edge "${edgeKey}" on stage "${ending.name}"`);
        }
      }
      for (const targetKey of targetKeys) {
        if (!ending.detail.edges.has(targetKey)) {
          throw new Error(`Unexpected compose target "${targetKey}" not declared on into stage "${ending.name}"`);
        }
      }
    }
    const targetMap: Record<string, RawTargetRef> = {};
    for (const targetKey of targetKeys) {
      const ref = rawTargets[targetKey];
      if (getInternal(pipelineInternals, ref) === undefined && typeof ref !== 'function') {
        throw new Error(`Compose target "${targetKey}" must be a Pipeline or a thunk returning a Pipeline`);
      }
      targetMap[targetKey] = ref as RawTargetRef;
    }
    targets = Object.freeze(targetMap);
  }

  const avail = new Map<string, Presence>(entry);
  const consumed = new Set<string>();
  for (const stage of stages) {
    if (stage.detail.kind === 'through') {
      applyDirectionStep(avail, consumed, stage.detail.request, 'request', stage.name, '');
    }
  }
  applyDirectionStep(avail, consumed, { needs: ending.requestNeeds, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }, 'request', ending.name, '');

  const intoEdges: [string, NormalizedIntoEdge][] = ending.detail.kind === 'into-named'
    ? [...ending.detail.edges.entries()].map(([k, e]) => [`Into stage "${ending.name}" edge "${k}"`, e])
    : ending.detail.kind === 'into-dynamic'
      ? [[`Dynamic into stage "${ending.name}"`, ending.detail.edge]]
      : [];
  for (const [label, edge] of intoEdges) {
    for (const key of edge.request.consumes) {
      if (consumed.has(key)) {
        throw new Error(`${label} consumes request key "${key}", which was already consumed and not re-provided`);
      }
    }
  }

  if (ending.returnSpec !== null) {
    validateUpwardArm(ending.returnSpec, new Set(), stages, stages.length - 1, exit, `ending "${ending.name}"`);
  }
  for (let i = 0; i < stages.length; i += 1) {
    const stage = stages[i]!;
    if (stage.returnSpec !== null) {
      validateUpwardArm(stage.returnSpec, new Set(), stages, i - 1, exit, `in-place return of stage "${stage.name}"`);
    }
  }

  return { space, entry, exit, stages: Object.freeze(stages), ending, targets, reqAvailAtEnding: avail };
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
      const name = rawDecl.name as string;
      const hasThrough = rawDecl.through !== undefined;
      const hasInto = rawDecl.into !== undefined;
      if (hasThrough && hasInto) throw new Error(`Stage "${name}" cannot declare both through and into`);

      const returnSpec = rawDecl.return !== undefined
        ? normalizeSpec(rawDecl.return as Record<string, unknown>, `stage "${name}".return`)
        : null;
      const topReqNeeds = normalizeSpec(
        (rawDecl.request as Record<string, unknown> | undefined)?.needs as Record<string, unknown> | undefined,
        `stage "${name}".request.needs`,
      );

      let requestNeeds = topReqNeeds;
      let detail: StageInternalKind;
      if (hasThrough) {
        if (rawDecl.request !== undefined) throw new Error(`Through stage "${name}" must declare request inside through.request`);
        const rawThrough = rawDecl.through as Record<string, unknown>;
        const request = normalizeDirectionEdge(rawThrough.request as Record<string, unknown> | undefined, `stage "${name}".through.request`);
        const response = normalizeDirectionEdge(rawThrough.response as Record<string, unknown> | undefined, `stage "${name}".through.response`);
        requestNeeds = request.needs;
        detail = { kind: 'through', request, response };
      } else if (hasInto) {
        const rawInto = rawDecl.into as Record<string, unknown>;
        if (DYNAMIC_INTO_BRAND in rawInto) {
          detail = {
            kind: 'into-dynamic',
            edge: normalizeIntoEdge((rawInto as unknown as DynamicIntoMarker<Record<string, unknown>>).edge, `stage "${name}".into(dynamic)`),
          };
        } else {
          const edgeNames = Object.keys(rawInto);
          if (edgeNames.length === 0) throw new Error(`Named into stage "${name}" must declare at least one edge`);
          const edges = new Map<string, NormalizedIntoEdge>();
          for (const edgeName of edgeNames) {
            edges.set(edgeName, normalizeIntoEdge(rawInto[edgeName] as Record<string, unknown>, `stage "${name}".into.${edgeName}`));
          }
          detail = { kind: 'into-named', edges };
        }
      } else {
        if (returnSpec === null) throw new Error(`Terminal stage "${name}" must declare a return spec`);
        detail = { kind: 'terminal' };
      }

      const stageHandle = Object.freeze({ name }) as unknown as Stage<any, any, any, any>;
      stageInternals.set(stageHandle, {
        name,
        requestNeeds,
        returnSpec,
        detail,
        execute: rawDecl.execute as StageInternal['execute'],
      });
      return stageHandle;
    },

    compose(rawSpec: Record<string, unknown>): Pipeline<any, any, any> {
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
