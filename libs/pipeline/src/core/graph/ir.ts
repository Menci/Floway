import {
  optional,
  OPTIONAL_SLOT,
  required,
  REQUIRED_SLOT,
  SERVICE_MARKER,
} from '../spec.ts';
import type { NormalizedSpec, Pipeline, SlotPresence } from '../spec.ts';

export const EMPTY_SPEC: NormalizedSpec = new Map();
export const EMPTY_CONSUMES: readonly string[] = Object.freeze([]);

interface DirectionEdge {
  readonly needs: NormalizedSpec;
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

interface OutgoingRequestEdge {
  readonly provides: NormalizedSpec;
  readonly consumes: readonly string[];
}

export interface NormalizedBranchEdge {
  readonly request: OutgoingRequestEdge;
  readonly response: DirectionEdge;
}

export type StageExecuteFn = (req: Record<string, unknown>, scope: unknown) => Promise<Record<string, unknown>>;

export interface StepInternal {
  readonly kind: 'step';
  readonly name: string;
  readonly request: DirectionEdge;
  readonly response: DirectionEdge;
  readonly shortCircuit: NormalizedSpec | null;
  readonly allowsServiceProvides: boolean;
  readonly execute: StageExecuteFn;
}

interface TerminalInternal {
  readonly kind: 'terminal';
  readonly name: string;
  readonly request: NormalizedSpec;
  readonly response: NormalizedSpec;
  readonly execute: StageExecuteFn;
}

export type BranchEdgesInternal =
  | { readonly kind: 'named'; readonly edges: ReadonlyMap<string, NormalizedBranchEdge> }
  | { readonly kind: 'dynamic'; readonly edge: NormalizedBranchEdge };

export interface BranchInternal {
  readonly name: string;
  readonly request: NormalizedSpec;
  readonly shortCircuit: NormalizedSpec | null;
  readonly allowsServiceProvides: boolean;
  readonly edges: BranchEdgesInternal;
  readonly execute: StageExecuteFn;
}

export type RawTargetRef = Pipeline<any, any, any> | (() => Pipeline<any, any, any>);

export type RawBranchTargets =
  | Readonly<Record<string, RawTargetRef>>
  | (() => Readonly<Record<string, RawTargetRef>>);

export interface BoundBranchInternal extends BranchInternal {
  readonly kind: 'branch';
  readonly targets: RawBranchTargets;
}

interface PipelineTailInternal {
  readonly kind: 'pipeline';
  readonly name: string;
  readonly target: PipelineInternal;
}

export type TailInternal = TerminalInternal | BoundBranchInternal | PipelineTailInternal;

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
  edges: BranchEdgesInternal,
  targetKey: string,
): NormalizedBranchEdge => (edges.kind === 'named' ? edges.edges.get(targetKey)! : edges.edge);

export const validateServiceMarker = (rawServices: unknown, context: string): void => {
  if (rawServices !== undefined && rawServices !== SERVICE_MARKER) {
    throw new Error(`Invalid services marker in ${context}; call service<S>()`);
  }
};

export const normalizeStageServices = (
  rawServices: unknown,
  context: string,
): { readonly allowsProvides: boolean } => {
  if (rawServices === undefined || rawServices === SERVICE_MARKER) {
    return { allowsProvides: false };
  }
  if (typeof rawServices !== 'object' || rawServices === null || Array.isArray(rawServices)) {
    throw new Error(`Invalid services marker in ${context}; call service<S>() or pass { needs?, provides? }`);
  }
  const record = rawServices as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'needs' && key !== 'provides') {
      throw new Error(`Unknown key "${key}" in ${context}; expected "needs" and/or "provides"`);
    }
    const marker = record[key];
    if (marker !== undefined && marker !== SERVICE_MARKER) {
      throw new Error(`Invalid services.${key} marker in ${context}; call service<S>()`);
    }
  }
  return { allowsProvides: record.provides === SERVICE_MARKER };
};

export const normalizeComposeSpec = (raw: Record<string, unknown> | undefined, context: string): NormalizedSpec => {
  if (raw === undefined) return EMPTY_SPEC;
  const map = new Map<string, SlotPresence>();
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value === required) {
      map.set(key, 'required');
    } else if (value === optional) {
      map.set(key, 'optional');
    } else {
      throw new Error(`Invalid presence marker for key "${key}" in ${context}`);
    }
  }
  return map;
};

export const normalizeStageSpec = (raw: Record<string, unknown> | undefined, context: string): NormalizedSpec => {
  if (raw === undefined) return EMPTY_SPEC;
  const map = new Map<string, SlotPresence>();
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value === REQUIRED_SLOT) {
      map.set(key, 'required');
    } else if (value === OPTIONAL_SLOT) {
      map.set(key, 'optional');
    } else {
      throw new Error(`Invalid slot marker for key "${key}" in ${context}; call required<T>() or optional<T>()`);
    }
  }
  return map;
};

const normalizeConsumes = (raw: readonly string[] | undefined): readonly string[] =>
  raw === undefined || raw.length === 0 ? EMPTY_CONSUMES : Object.freeze([...new Set(raw)]);

export const normalizeDirectionEdge = (raw: Record<string, unknown> | undefined, context: string): DirectionEdge =>
  raw === undefined
    ? { needs: EMPTY_SPEC, provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES }
    : {
        needs: normalizeStageSpec(raw.needs as Record<string, unknown> | undefined, `${context}.needs`),
        provides: normalizeStageSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
        consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
      };

const normalizeBranchOutgoingRequest = (
  raw: Record<string, unknown> | undefined,
  context: string,
): OutgoingRequestEdge => {
  if (raw === undefined) return { provides: EMPTY_SPEC, consumes: EMPTY_CONSUMES };
  if (raw.needs !== undefined) {
    throw new Error(`Branch edge "${context}" must declare request needs at top-level branch.request`);
  }
  return {
    provides: normalizeStageSpec(raw.provides as Record<string, unknown> | undefined, `${context}.provides`),
    consumes: normalizeConsumes(raw.consumes as readonly string[] | undefined),
  };
};

export const normalizeBranchEdge = (raw: Record<string, unknown>, context: string): NormalizedBranchEdge => ({
  request: normalizeBranchOutgoingRequest(raw.request as Record<string, unknown> | undefined, `${context}.request`),
  response: normalizeDirectionEdge(raw.response as Record<string, unknown> | undefined, `${context}.response`),
});
