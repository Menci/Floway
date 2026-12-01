import { isEqual } from 'es-toolkit';

import type { ChatServeFailure } from './protocol-errors.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import {
  AffinityCodec,
  affinityIdentityOf,
  createLegacyAffinityIdentityResolver,
  type AffinityIdentity,
  type AffinityTarget,
  type DecodedAffinityBlob,
  type LegacyAffinityIdentityResolver,
  type OpaqueBlobCompatibilityIdentity,
} from '../../../common/lib/affinity-codec.ts';
import { materializeOpaqueBlobCompatibilityIdentity, type AliasRules } from '@floway-dev/protocols/common';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream';

export {
  AffinityCodec,
  affinityIdentityOf,
  createLegacyAffinityIdentityResolver,
  type AffinityIdentity,
  type AffinityTarget,
  type DecodedAffinityBlob,
  type LegacyAffinityIdentityResolver,
  type OpaqueBlobCompatibilityIdentity,
};

export interface AffinityEgressOptions {
  readonly codec: Pick<AffinityCodec, 'wrap'>;
  readonly affinity: AffinityIdentity;
}

export interface AffinityRequestAnalysis<T> {
  readonly requiredTargets: readonly AffinityIdentity[];
  readonly evaluateCandidate: (candidate: ModelCandidate) => CandidateAffinityEvaluation<T>;
}

export type CandidateAffinityEvaluation<T> =
  | { readonly kind: 'rejected' }
  | { readonly kind: 'accepted'; readonly degrades: boolean; readonly preferred?: boolean; readonly materialize: () => T };

export interface AffinityCandidateSelection<T> {
  readonly candidates: readonly ModelCandidate[];
  readonly payloadFor: (candidate: ModelCandidate) => T;
}

export type AffinitySelectionFailure = Extract<ChatServeFailure, { kind: 'routing-unavailable' }>;

export type OptionalAffinityBlobProjection =
  | { readonly kind: 'preserve'; readonly value: string; readonly preferred: boolean }
  | { readonly kind: 'remove'; readonly incompatible: boolean; readonly degrades: boolean; readonly preferred: boolean };

export type RequiredAffinityBlobProjection =
  | OptionalAffinityBlobProjection
  | { readonly kind: 'reject'; readonly requiredTarget: AffinityIdentity };

const sameCompatibilityIdentity = (
  left: OpaqueBlobCompatibilityIdentity,
  right: OpaqueBlobCompatibilityIdentity,
): boolean => left.upstreamId === right.upstreamId && left.key === right.key;

const candidateMatchesExactTarget = (candidate: ModelCandidate, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId
  && candidate.model.id === affinity.modelId
  // Alias targets carry a rules object while direct candidates omit it; empty
  // objects describe the same no-overlay variant.
  && isEqual(candidate.rules ?? {}, affinity.rules ?? {});

const candidateMatchesPhysicalTarget = (candidate: ModelCandidate, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId && candidate.model.id === affinity.modelId;

export const compatibilityIdentityForCandidate = (
  candidate: { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
): OpaqueBlobCompatibilityIdentity =>
  materializeOpaqueBlobCompatibilityIdentity(
    candidate.model.opaqueBlobCompatibilityScope,
    candidate.upstream.id,
    candidate.model.upstreamModelId,
  );

export const affinityIdentityForCandidate = (
  candidate: { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel; readonly rules?: AliasRules },
): AffinityIdentity => ({
  upstreamId: candidate.upstream.id,
  modelId: candidate.model.id,
  ...(candidate.rules !== undefined ? { rules: candidate.rules } : {}),
  opaqueBlobCompatibilityIdentity: compatibilityIdentityForCandidate(candidate),
});

export const candidateSatisfiesAffinityIdentity = (candidate: ModelCandidate, target: AffinityIdentity): boolean =>
  sameCompatibilityIdentity(compatibilityIdentityForCandidate(candidate), target.opaqueBlobCompatibilityIdentity);

export const projectOptionalAffinityBlob = (
  decoded: DecodedAffinityBlob,
  candidate: ModelCandidate,
): OptionalAffinityBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const target: AffinityIdentity = {
    ...decoded.affinity,
    opaqueBlobCompatibilityIdentity: decoded.opaqueBlobCompatibilityIdentity,
  };
  const compatible = candidateSatisfiesAffinityIdentity(candidate, target);
  const preferred = compatible && candidateMatchesExactTarget(candidate, decoded.affinity);
  if (!compatible || decoded.value === undefined) {
    return {
      kind: 'remove',
      incompatible: !compatible,
      degrades: decoded.value !== undefined,
      preferred: decoded.value === undefined || preferred,
    };
  }
  return { kind: 'preserve', value: decoded.value, preferred };
};

export const isIncompatibleAffinityProjection = (projection: OptionalAffinityBlobProjection): boolean =>
  projection.kind === 'remove' && projection.incompatible;

export const incompatibleReasoningParts = <Part>(
  parts: readonly Part[],
  projections: ReadonlyMap<number, OptionalAffinityBlobProjection>,
  isReasoning: (part: Part) => boolean,
): ReadonlySet<number> => {
  const dropped = new Set<number>();
  if (![...projections.values()].some(isIncompatibleAffinityProjection)) return dropped;
  // An unmarked part shares its assistant turn's affinity; an explicit carrier
  // takes precedence, including a foreign signature we cannot classify.
  for (const [index, part] of parts.entries()) {
    if (!isReasoning(part)) continue;
    const projection = projections.get(index);
    if (projection === undefined || isIncompatibleAffinityProjection(projection)) dropped.add(index);
  }
  return dropped;
};

export const projectRequiredAffinityBlob = (
  decoded: DecodedAffinityBlob,
  candidate: ModelCandidate,
): RequiredAffinityBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const target: AffinityIdentity = {
    ...decoded.affinity,
    opaqueBlobCompatibilityIdentity: decoded.opaqueBlobCompatibilityIdentity,
  };
  if (!candidateSatisfiesAffinityIdentity(candidate, target)) return { kind: 'reject', requiredTarget: target };
  const preferred = candidateMatchesPhysicalTarget(candidate, decoded.affinity);
  if (decoded.value === undefined) return { kind: 'remove', incompatible: false, degrades: false, preferred };
  return { kind: 'preserve', value: decoded.value, preferred };
};

export const defineAffinityRequest = <T>(
  requiredTargets: readonly AffinityIdentity[],
  evaluate: (candidate: ModelCandidate) => CandidateAffinityEvaluation<T>,
): AffinityRequestAnalysis<T> => {
  const uniqueRequiredTargets: AffinityIdentity[] = [];
  for (const target of requiredTargets) {
    if (!uniqueRequiredTargets.some(existing => sameCompatibilityIdentity(
      existing.opaqueBlobCompatibilityIdentity,
      target.opaqueBlobCompatibilityIdentity,
    ))) uniqueRequiredTargets.push(target);
  }
  const evaluations = new WeakMap<ModelCandidate, CandidateAffinityEvaluation<T>>();
  return {
    requiredTargets: uniqueRequiredTargets,
    evaluateCandidate: candidate => {
      const existing = evaluations.get(candidate);
      if (existing !== undefined) return existing;
      const candidateEvaluation = evaluate(candidate);
      const satisfiesRequirements = uniqueRequiredTargets.every(target =>
        candidateSatisfiesAffinityIdentity(candidate, target));
      if ((candidateEvaluation.kind === 'accepted') !== satisfiesRequirements) {
        throw new Error('Affinity candidate evaluation disagrees with the request requirement analysis');
      }
      if (candidateEvaluation.kind === 'rejected') {
        evaluations.set(candidate, candidateEvaluation);
        return candidateEvaluation;
      }
      let materialized: { readonly value: T } | undefined;
      const accepted: CandidateAffinityEvaluation<T> = {
        kind: 'accepted',
        degrades: candidateEvaluation.degrades,
        preferred: candidateEvaluation.preferred !== false,
        materialize: () => {
          materialized ??= { value: candidateEvaluation.materialize() };
          return materialized.value;
        },
      };
      evaluations.set(candidate, accepted);
      return accepted;
    },
  };
};

// Consumes affinity positions immediately when building attempt targets so
// candidate ordering (`preferred`, `compatible`, `degrading`) and payload
// projection are decided in one pass without carrying separate side channels.
export const selectAffinityCandidates = <T>(
  candidates: readonly ModelCandidate[],
  affinity: AffinityRequestAnalysis<T>,
): AffinityCandidateSelection<T> | AffinitySelectionFailure => {
  if (affinity.requiredTargets.length > 1) {
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires multiple incompatible targets: ${affinity.requiredTargets.map(target => `'${target.upstreamId}/${target.modelId}'`).join(', ')}.`,
    };
  }

  const accepted: Array<{
    readonly candidate: ModelCandidate;
    readonly evaluation: Extract<CandidateAffinityEvaluation<T>, { kind: 'accepted' }>;
  }> = [];
  for (const candidate of candidates) {
    const evaluation = affinity.evaluateCandidate(candidate);
    if (evaluation.kind === 'accepted') accepted.push({ candidate, evaluation });
  }
  if (affinity.requiredTargets.length === 1 && accepted.length === 0) {
    const [required] = affinity.requiredTargets;
    return {
      kind: 'routing-unavailable',
      message: `Client-carried state requires unavailable target '${required!.upstreamId}/${required!.modelId}'.`,
    };
  }

  const preferred: typeof accepted = [];
  const compatible: typeof accepted = [];
  const degrading: typeof accepted = [];
  for (const item of accepted) {
    if (item.evaluation.degrades) degrading.push(item);
    else if (item.evaluation.preferred) preferred.push(item);
    else compatible.push(item);
  }
  const ordered = preferred.length === 0 && compatible.length === 0
    ? accepted
    : [...preferred, ...compatible, ...degrading];
  const evaluations = new WeakMap(ordered.map(item => [item.candidate, item.evaluation]));
  return {
    candidates: ordered.map(item => item.candidate),
    payloadFor: candidate => {
      const evaluation = evaluations.get(candidate);
      if (evaluation === undefined) throw new Error('Affinity payload requested for a candidate outside the selected set');
      return evaluation.materialize();
    },
  };
};
