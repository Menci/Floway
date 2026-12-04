import { optional, required } from '../spec.ts';
import type { ExtractorMap, NormalizedSpec, Pipeline, Presence, RawExtractor } from '../spec.ts';

export const EMPTY_SPEC: NormalizedSpec = new Map();
export const EMPTY_CONSUMES: readonly string[] = Object.freeze([]);
export const EMPTY_EXTRACTORS: ExtractorMap = new Map();

export interface FactSpaceInternal {
  readonly requestExtractors: ExtractorMap;
  readonly responseExtractors: ExtractorMap;
}

export interface NormalizedDirectionEdge {
  readonly needs: NormalizedSpec;
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface NormalizedIntoEdge {
  readonly targetSpace: FactSpaceInternal | null;
  readonly request: { readonly provides: NormalizedSpec; readonly consumes: readonly string[] };
  readonly response: NormalizedDirectionEdge;
}

export type StageInternalKind =
  | { readonly kind: 'terminal' }
  | { readonly kind: 'through'; readonly request: NormalizedDirectionEdge; readonly response: NormalizedDirectionEdge }
  | { readonly kind: 'into-named'; readonly edges: ReadonlyMap<string, NormalizedIntoEdge> }
  | { readonly kind: 'into-dynamic'; readonly edge: NormalizedIntoEdge };

export interface StageInternal {
  readonly name: string;
  readonly requestNeeds: NormalizedSpec;
  readonly returnSpec: NormalizedSpec | null;
  readonly detail: StageInternalKind;
  readonly execute: (facts: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;
}

export type RawTargetRef = Pipeline<any, any, any> | (() => Pipeline<any, any, any>);

export interface PipelineInternal {
  readonly space: FactSpaceInternal;
  readonly entry: NormalizedSpec;
  readonly exit: NormalizedSpec;
  readonly stages: readonly StageInternal[];
  readonly ending: StageInternal;
  readonly targets: Readonly<Record<string, RawTargetRef>> | null;
  readonly reqAvailAtEnding: NormalizedSpec;
}

export interface EntryInternal {
  readonly pipeline: PipelineInternal;
  readonly resolvedTargets: ReadonlyMap<PipelineInternal, ReadonlyMap<string, PipelineInternal>>;
}

export const spaceInternals = new WeakMap<object, FactSpaceInternal>();
export const stageInternals = new WeakMap<object, StageInternal>();
export const pipelineInternals = new WeakMap<object, PipelineInternal>();
export const entryInternals = new WeakMap<object, EntryInternal>();

export const getInternal = <T>(map: WeakMap<object, T>, handle: unknown): T | undefined =>
  typeof handle === 'object' && handle !== null ? map.get(handle) : undefined;

export const edgeForTarget = (
  detail: Extract<StageInternalKind, { kind: 'into-named' | 'into-dynamic' }>,
  targetKey: string,
): NormalizedIntoEdge => (detail.kind === 'into-named' ? detail.edges.get(targetKey)! : detail.edge);

export const normalizeSpec = (raw: Record<string, unknown> | undefined, context: string): NormalizedSpec => {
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

export const normalizeConsumes = (raw: readonly string[] | undefined): readonly string[] =>
  raw === undefined || raw.length === 0 ? EMPTY_CONSUMES : Object.freeze([...new Set(raw)]);

export const normalizeDirectionEdge = (raw: Record<string, unknown> | undefined, context: string): NormalizedDirectionEdge =>
  raw === undefined
    ? { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }
    : {
        needs: normalizeSpec(raw.needs as Record<string, unknown> | undefined, `${context}.needs`),
        provides: normalizeSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
        consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
      };

export const normalizeIntoEdge = (raw: Record<string, unknown>, context: string): NormalizedIntoEdge => {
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

export const normalizeExtractors = (parent: ExtractorMap, overrides: Record<string, unknown> | undefined): ExtractorMap => {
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
