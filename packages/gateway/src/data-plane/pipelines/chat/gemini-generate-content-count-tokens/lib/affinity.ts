import { isEqual } from 'es-toolkit';
import { klona } from 'klona/json';

import type { GeminiCountTokensAttemptTarget } from './facts.ts';
import type { CandidateEntry } from '../../../common/facts.ts';
import type { AffinityCodec, AffinityTarget, DecodedAffinityBlob } from '../../../common/lib/affinity.ts';
import {
  materializeOpaqueBlobCompatibilityIdentity,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

interface BlobLocation {
  readonly contentIndex: number;
  readonly partIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

type OptionalBlobProjection =
  | { readonly kind: 'preserve'; readonly value: string; readonly preferred: boolean }
  | { readonly kind: 'remove'; readonly incompatible: boolean; readonly degrades: boolean; readonly preferred: boolean };

const sameCompatibilityIdentity = (
  left: OpaqueBlobCompatibilityIdentity,
  right: OpaqueBlobCompatibilityIdentity,
): boolean => left.upstreamId === right.upstreamId && left.key === right.key;

const compatibilityIdentityFor = (candidate: CandidateEntry): OpaqueBlobCompatibilityIdentity =>
  materializeOpaqueBlobCompatibilityIdentity(
    candidate.model.opaqueBlobCompatibilityScope,
    candidate.upstream.id,
    candidate.model.upstreamModelId,
  );

const matchesExactTarget = (candidate: CandidateEntry, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId
  && candidate.model.id === affinity.modelId
  && isEqual(candidate.rules ?? {}, affinity.rules ?? {});

const projectOptionalBlob = (
  decoded: DecodedAffinityBlob,
  candidate: CandidateEntry,
): OptionalBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const compatible = sameCompatibilityIdentity(
    compatibilityIdentityFor(candidate),
    decoded.opaqueBlobCompatibilityIdentity,
  );
  const preferred = compatible && matchesExactTarget(candidate, decoded.affinity);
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

const isIncompatibleProjection = (projection: OptionalBlobProjection): boolean =>
  projection.kind === 'remove' && projection.incompatible;

const incompatibleThoughtParts = (
  parts: readonly GeminiGenerateContentPart[],
  projections: ReadonlyMap<number, OptionalBlobProjection>,
): ReadonlySet<number> => {
  const dropped = new Set<number>();
  if (![...projections.values()].some(isIncompatibleProjection)) return dropped;
  for (const [index, part] of parts.entries()) {
    if (part.thought !== true || part.functionCall !== undefined || part.functionResponse !== undefined) continue;
    const projection = projections.get(index);
    if (projection === undefined || isIncompatibleProjection(projection)) dropped.add(index);
  }
  return dropped;
};

const hasPartContent = (part: GeminiGenerateContentPart): boolean => {
  const { text, thought: _thought, thoughtSignature: _signature, ...data } = part;
  return (typeof text === 'string' && text.length > 0) || Object.keys(data).length > 0;
};

export const buildGeminiCountTokensAffinityTargets = async (
  payload: GeminiGenerateContentCountTokensPayload,
  candidates: readonly CandidateEntry[],
  codec: Pick<AffinityCodec, 'unwrap'>,
): Promise<readonly GeminiCountTokensAttemptTarget[]> => {
  const baseGeneration: GeminiGenerateContentPayload = payload.generateContentRequest ?? {
    contents: payload.contents ?? [],
  };

  const locations: BlobLocation[] = [];
  for (const [contentIndex, content] of (baseGeneration.contents ?? []).entries()) {
    if (content.role !== 'model') continue;
    for (const [partIndex, part] of (content.parts ?? []).entries()) {
      if (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '') continue;
      locations.push({
        contentIndex,
        partIndex,
        decoded: await codec.unwrap(part.thoughtSignature, 'gemini-generate-content.part.thoughtSignature'),
      });
    }
  }

  const locationsByContent = Map.groupBy(locations, location => location.contentIndex);
  const preferred: GeminiCountTokensAttemptTarget[] = [];
  const compatible: GeminiCountTokensAttemptTarget[] = [];
  const degrading: GeminiCountTokensAttemptTarget[] = [];

  for (const candidate of candidates) {
    const contentPlans = [...locationsByContent].map(([contentIndex, contentLocations]) => {
      const parts = baseGeneration.contents[contentIndex]?.parts ?? [];
      const projections = new Map(
        contentLocations.map(({ partIndex, decoded }) => [partIndex, projectOptionalBlob(decoded, candidate)]),
      );
      const dropped = incompatibleThoughtParts(parts, projections);
      return { contentIndex, projections, dropped };
    });

    const allProjections = contentPlans.flatMap(plan => [...plan.projections.values()]);
    const isDegrading = contentPlans.some(plan => plan.dropped.size > 0)
      || allProjections.some(projection => projection.kind === 'remove' && projection.degrades);
    const isPreferred = allProjections.every(projection => projection.preferred);

    // Preserve JSON.rawJSON numeric tokens across affinity payload cloning.
    const projectedGeneration = klona(baseGeneration);
    if (contentPlans.length > 0 && projectedGeneration.contents !== undefined) {
      const emptied = new Set<number>();
      for (const { contentIndex, projections, dropped } of contentPlans) {
        const content = projectedGeneration.contents[contentIndex];
        if (content?.parts === undefined) continue;
        content.parts = content.parts.flatMap<GeminiGenerateContentPart>((part, partIndex) => {
          if (dropped.has(partIndex)) return [];
          const projection = projections.get(partIndex);
          if (projection === undefined) return [part];
          if (projection.kind === 'preserve') return [{ ...part, thoughtSignature: projection.value }];
          const { thoughtSignature: _signature, ...replacement } = part;
          return hasPartContent(replacement) ? [replacement] : [];
        });
        if (content.parts.length === 0) emptied.add(contentIndex);
      }
      projectedGeneration.contents = projectedGeneration.contents.filter((_, index) => !emptied.has(index));
    }

    const candidatePayload: GeminiGenerateContentCountTokensPayload = payload.generateContentRequest === undefined
      ? { contents: projectedGeneration.contents ?? [] }
      : {
          generateContentRequest: {
            ...klona(payload.generateContentRequest),
            ...projectedGeneration,
          },
        };

    const target: GeminiCountTokensAttemptTarget = {
      ...candidate,
      payload: candidatePayload,
    };
    if (isDegrading) degrading.push(target);
    else if (isPreferred) preferred.push(target);
    else compatible.push(target);
  }

  return [...preferred, ...compatible, ...degrading];
};
