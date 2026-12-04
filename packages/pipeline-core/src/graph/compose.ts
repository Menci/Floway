import {
  EMPTY_CONSUMES,
  EMPTY_SPEC,
  getInternal,
  normalizeSpec,
  pipelineInternals,
  stageInternals,
} from './ir.ts';
import type {
  FactSpaceInternal,
  NormalizedDirectionEdge,
  NormalizedIntoEdge,
  PipelineInternal,
  RawTargetRef,
  StageInternal,
} from './ir.ts';
import { optional, required } from '../spec.ts';
import type { NormalizedSpec, Presence } from '../spec.ts';

export const presenceLabel = (presence: Presence | undefined): string =>
  presence === required ? 'required' : presence === optional ? 'optional' : 'unavailable';

export const applyConsumeProvide = (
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

export const applyDirectionStep = (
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

export const validateUpwardArm = (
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

export const validateCompose = (space: FactSpaceInternal, rawSpec: Record<string, unknown>): PipelineInternal => {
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
