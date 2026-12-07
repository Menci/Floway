import { optional, required } from '../spec.ts';
import type { NormalizedSpec, Pipeline, Presence } from '../spec.ts';

export const EMPTY_SPEC: NormalizedSpec = new Map();
export const EMPTY_CONSUMES: readonly string[] = Object.freeze([]);

export interface NormalizedRequestEdge {
  readonly needs: NormalizedSpec;
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface OutgoingRequestEdge {
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface NormalizedResponseEdge {
  readonly needs: NormalizedSpec;
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface NormalizedBranchEdge {
  readonly request: OutgoingRequestEdge;
  readonly response: NormalizedResponseEdge;
}

export interface StepInternal {
  readonly kind: 'step';
  readonly name: string;
  readonly request: NormalizedRequestEdge;
  readonly response: NormalizedResponseEdge;
  readonly shortCircuitSpec: NormalizedSpec | null;
  readonly execute: (req: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;
}

export interface TerminalInternal {
  readonly kind: 'terminal';
  readonly name: string;
  readonly requestNeeds: NormalizedSpec;
  readonly responseSpec: NormalizedSpec;
  readonly execute: (req: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;
}

export type BranchEdgesInternal =
  | { readonly kind: 'named'; readonly edges: ReadonlyMap<string, NormalizedBranchEdge> }
  | { readonly kind: 'dynamic'; readonly edge: NormalizedBranchEdge };

export interface BranchInternal {
  readonly name: string;
  readonly requestNeeds: NormalizedSpec;
  readonly shortCircuitSpec: NormalizedSpec | null;
  readonly branchEdges: BranchEdgesInternal;
  readonly execute: (req: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;
}

export type RawTargetRef = Pipeline<any, any, any> | (() => Pipeline<any, any, any>);

export interface BoundBranchInternal {
  readonly kind: 'branch';
  readonly branch: BranchInternal;
  readonly targets: Readonly<Record<string, RawTargetRef>>;
}

export type TailInternal = TerminalInternal | BoundBranchInternal;

export interface PipelineInternal {
  readonly name: string;
  readonly request: NormalizedSpec;
  readonly response: NormalizedSpec;
  readonly steps: readonly StepInternal[];
  readonly tail: TailInternal;
}

export interface CompiledPipelineInternal {
  readonly pipeline: PipelineInternal;
  readonly resolvedTargets: ReadonlyMap<PipelineInternal, ReadonlyMap<string, PipelineInternal>>;
}

export const knownSpaces = new WeakSet<object>();
export const stepInternals = new WeakMap<object, StepInternal>();
export const branchInternals = new WeakMap<object, BranchInternal>();
export const tailInternals = new WeakMap<object, TailInternal>();
export const pipelineInternals = new WeakMap<object, PipelineInternal>();
export const compiledInternals = new WeakMap<object, CompiledPipelineInternal>();

export const getInternal = <T>(map: WeakMap<object, T>, handle: unknown): T | undefined =>
  typeof handle === 'object' && handle !== null ? map.get(handle) : undefined;

export const edgeForTarget = (
  branchEdges: BranchEdgesInternal,
  targetKey: string,
): NormalizedBranchEdge => (branchEdges.kind === 'named' ? branchEdges.edges.get(targetKey)! : branchEdges.edge);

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

export const normalizeStepRequest = (raw: Record<string, unknown> | undefined, context: string): NormalizedRequestEdge =>
  raw === undefined
    ? { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }
    : {
        needs: normalizeSpec(raw.needs as Record<string, unknown> | undefined, `${context}.needs`),
        provides: normalizeSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
        consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
      };

export const normalizeBranchOutgoingRequest = (
  raw: Record<string, unknown> | undefined,
  context: string,
): OutgoingRequestEdge => {
  if (raw === undefined) return { provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES };
  if (raw.needs !== undefined) {
    throw new Error(`Branch edge "${context}" must declare request needs at top-level branch.request`);
  }
  return {
    provides: normalizeSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
    consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
  };
};

export const normalizeResponseEdge = (raw: Record<string, unknown> | undefined, context: string): NormalizedResponseEdge =>
  raw === undefined
    ? { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }
    : {
        needs: normalizeSpec(raw.needs as Record<string, unknown> | undefined, `${context}.needs`),
        provides: normalizeSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
        consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
      };

export const normalizeBranchEdge = (raw: Record<string, unknown>, context: string): NormalizedBranchEdge => {
  if (raw.space !== undefined && (typeof raw.space !== 'object' || raw.space === null || !knownSpaces.has(raw.space))) {
    throw new Error(`Invalid target space in ${context}`);
  }
  return {
    request: normalizeBranchOutgoingRequest(raw.request as Record<string, unknown> | undefined, `${context}.request`),
    response: normalizeResponseEdge(raw.response as Record<string, unknown> | undefined, `${context}.response`),
  };
};
