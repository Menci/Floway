import { klona } from 'klona/json';

import {
  affinityIdentityOf,
  type AffinityCodec,
  type AffinityIdentity,
  type DecodedAffinityBlob,
} from '../../../../common/lib/affinity.ts';
import {
  candidateSatisfiesAffinityIdentity,
  defineAffinityRequest,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  projectRequiredAffinityBlob,
  type AffinityCandidate,
  type AffinityRequestAnalysis,
  type OptionalAffinityBlobProjection,
} from '../../../common/lib/affinity/selection.ts';
import { isOpenAIResponsesCompactShimItem } from '../compaction.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

interface OpenAIResponsesBlobLocation {
  readonly itemIndex: number;
  readonly slot: 'encrypted_content' | 'fingerprint' | `content.${number}.encrypted_content`;
  readonly contentIndex?: number;
  readonly decoded: DecodedAffinityBlob;
}

interface OpenAIResponsesBlobAnalysis extends OpenAIResponsesBlobLocation {
  readonly required: boolean;
}

interface OpenAIResponsesItemAnalysis {
  readonly itemIndex: number;
  readonly type: CanonicalOpenAIResponsesInputItem['type'];
  readonly synthetic: boolean;
  readonly blobs: readonly OpenAIResponsesBlobAnalysis[];
  readonly inheritedRequiredTarget?: AffinityIdentity;
}

interface OpenAIResponsesRequestAnalysis {
  readonly requiredTargets: readonly AffinityIdentity[];
  readonly items: readonly OpenAIResponsesItemAnalysis[];
}

interface OpenAIResponsesBlobCandidateProjection {
  readonly location: OpenAIResponsesBlobLocation;
  readonly projection: OptionalAffinityBlobProjection;
}

const canonicalItemType = (itemType: string): string =>
  itemType === 'compaction' || itemType === 'compaction_summary' || itemType === 'context_compaction'
    ? 'compaction'
    : itemType;

const carrierDomain = (itemType: string, slot: string): string =>
  `openai-responses.${canonicalItemType(itemType)}.${slot}`;

const itemInheritsRequiredTarget = (item: CanonicalOpenAIResponsesInputItem): boolean =>
  !isOpenAIResponsesCompactShimItem(item)
  && ['compaction', 'compaction_summary', 'context_compaction', 'program', 'program_output'].includes(item.type);

const blobRequiresOriginalTarget = (
  item: CanonicalOpenAIResponsesInputItem,
  decoded: DecodedAffinityBlob,
): boolean =>
  item.type === 'compaction' || item.type === 'compaction_summary' || item.type === 'context_compaction'
    ? decoded.kind === 'owned' && decoded.value !== undefined
    : itemInheritsRequiredTarget(item);

const opaqueBlobLocations = async (
  items: readonly CanonicalOpenAIResponsesInputItem[],
  codec: Pick<AffinityCodec, 'unwrap'>,
): Promise<OpenAIResponsesBlobLocation[]> => {
  const locations: OpenAIResponsesBlobLocation[] = [];
  for (const [itemIndex, item] of items.entries()) {
    const topLevel = 'encrypted_content' in item ? item.encrypted_content : undefined;
    if (typeof topLevel === 'string' && !isOpenAIResponsesCompactShimItem(item)) {
      locations.push({
        itemIndex,
        slot: 'encrypted_content',
        decoded: await codec.unwrap(topLevel, carrierDomain(item.type, 'encrypted_content')),
      });
    }
    if (item.type === 'program' && typeof item.fingerprint === 'string') {
      locations.push({
        itemIndex,
        slot: 'fingerprint',
        decoded: await codec.unwrap(item.fingerprint, carrierDomain(item.type, 'fingerprint')),
      });
    }
    if (item.type !== 'agent_message') continue;
    for (const [contentIndex, content] of item.content.entries()) {
      if (content.type !== 'encrypted_content' || typeof content.encrypted_content !== 'string') continue;
      locations.push({
        itemIndex,
        slot: `content.${contentIndex}.encrypted_content`,
        contentIndex,
        decoded: await codec.unwrap(
          content.encrypted_content,
          carrierDomain(item.type, `content.${contentIndex}.encrypted_content`),
        ),
      });
    }
  }
  return locations;
};

const analyzeOpenAIResponsesRequest = (
  items: readonly CanonicalOpenAIResponsesInputItem[],
  locations: readonly OpenAIResponsesBlobLocation[],
): OpenAIResponsesRequestAnalysis => {
  const locationsByItem = Map.groupBy(locations, location => location.itemIndex);
  const requiredTargets: AffinityIdentity[] = [];
  const itemAnalyses: OpenAIResponsesItemAnalysis[] = [];
  let latestOwnedTarget: AffinityIdentity | undefined;

  for (const [itemIndex, item] of items.entries()) {
    const itemLocations = locationsByItem.get(itemIndex) ?? [];
    const blobs = itemLocations.map(location => {
      const required = blobRequiresOriginalTarget(item, location.decoded);
      if (location.decoded.kind === 'owned') {
        latestOwnedTarget = affinityIdentityOf(location.decoded);
        if (required) requiredTargets.push(latestOwnedTarget);
      }
      return { ...location, required };
    });
    const inheritedRequiredTarget = itemInheritsRequiredTarget(item) && itemLocations.length === 0
      ? latestOwnedTarget
      : undefined;
    if (inheritedRequiredTarget !== undefined) requiredTargets.push(inheritedRequiredTarget);
    if (blobs.length === 0 && inheritedRequiredTarget === undefined) continue;

    itemAnalyses.push({
      itemIndex,
      type: item.type,
      synthetic: blobs.some(blob => blob.decoded.kind === 'owned' && blob.decoded.syntheticItem === true),
      blobs,
      ...(inheritedRequiredTarget !== undefined ? { inheritedRequiredTarget } : {}),
    });
  }

  return { requiredTargets, items: itemAnalyses };
};

const projectItemTopLevelSlot = (
  item: CanonicalOpenAIResponsesInputItem,
  slot: 'encrypted_content' | 'fingerprint',
  projection: OptionalAffinityBlobProjection,
): CanonicalOpenAIResponsesInputItem => {
  if (slot === 'fingerprint' && item.type === 'program') {
    if (projection.kind === 'preserve') return { ...item, fingerprint: projection.value };
    const { fingerprint: _fingerprint, ...rest } = item;
    return rest as CanonicalOpenAIResponsesInputItem;
  }
  if (slot === 'encrypted_content' && 'encrypted_content' in item) {
    if (projection.kind === 'preserve') return { ...item, encrypted_content: projection.value };
    const { encrypted_content: _encrypted, ...rest } = item;
    return rest as CanonicalOpenAIResponsesInputItem;
  }
  return item;
};

const materializeOpenAIResponsesPayload = (
  payload: CanonicalOpenAIResponsesPayload,
  projectionsByItem: ReadonlyMap<number, readonly OpenAIResponsesBlobCandidateProjection[] | null>,
): CanonicalOpenAIResponsesPayload => {
  // Use klona/json so JSON.rawJSON tokens carried by translated payloads survive cloning.
  const cloned = klona(payload);
  if (projectionsByItem.size === 0) return cloned;

  const input = cloned.input.flatMap((item, itemIndex): CanonicalOpenAIResponsesInputItem[] => {
    const projections = projectionsByItem.get(itemIndex);
    if (projections === undefined) return [item];
    if (projections === null) return [];

    let replacement = item;
    for (const { location, projection } of projections) {
      if (location.slot === 'encrypted_content' || location.slot === 'fingerprint') {
        replacement = projectItemTopLevelSlot(replacement, location.slot, projection);
      }
    }

    if (replacement.type === 'agent_message') {
      const nested = new Map(
        projections.flatMap(projection =>
          projection.location.contentIndex === undefined
            ? []
            : [[projection.location.contentIndex, projection] as const]),
      );
      if (nested.size > 0) {
        replacement = {
          ...replacement,
          content: replacement.content.flatMap((content, contentIndex) => {
            const projected = nested.get(contentIndex);
            if (projected === undefined) return [content];
            return projected.projection.kind === 'preserve'
              ? [{ ...content, encrypted_content: projected.projection.value }]
              : [];
          }),
        };
      }
    }

    return [replacement];
  });
  return { ...cloned, input };
};

const evaluateOpenAIResponsesCandidate = (
  payload: CanonicalOpenAIResponsesPayload,
  analysis: OpenAIResponsesRequestAnalysis,
  candidate: AffinityCandidate,
) => {
  const unsatisfiedTargets: AffinityIdentity[] = [];
  const projectionsByItem = new Map<number, readonly OpenAIResponsesBlobCandidateProjection[] | null>();
  let degrades = false;

  for (const item of analysis.items) {
    if (
      item.inheritedRequiredTarget !== undefined
      && !candidateSatisfiesAffinityIdentity(candidate, item.inheritedRequiredTarget)
    ) {
      unsatisfiedTargets.push(item.inheritedRequiredTarget);
    }

    const projections: OpenAIResponsesBlobCandidateProjection[] = [];
    for (const blob of item.blobs) {
      const projection = blob.required
        ? projectRequiredAffinityBlob(blob.decoded, candidate)
        : projectOptionalAffinityBlob(blob.decoded, candidate);
      if (projection.kind === 'reject') {
        unsatisfiedTargets.push(projection.requiredTarget);
        continue;
      }
      if (!item.synthetic && projection.kind === 'remove') degrades ||= projection.degrades;
      projections.push({ location: blob, projection });
    }
    const dropsReasoning = item.type === 'reasoning'
      && projections.some(({ projection }) => isIncompatibleAffinityProjection(projection));
    if (item.synthetic || dropsReasoning) {
      degrades ||= !item.synthetic;
      projectionsByItem.set(item.itemIndex, null);
      continue;
    }
    if (projections.length > 0) projectionsByItem.set(item.itemIndex, projections);
  }

  if (unsatisfiedTargets.length > 0) return { kind: 'rejected' as const };
  return {
    kind: 'accepted' as const,
    degrades,
    preferred: analysis.items.every(item => {
      if (item.inheritedRequiredTarget !== undefined) {
        const target = item.inheritedRequiredTarget;
        if (candidate.upstream.id !== target.upstreamId || candidate.model.id !== target.modelId) {
          return false;
        }
      }
      return (projectionsByItem.get(item.itemIndex) ?? []).every(projection => projection.projection.preferred);
    }),
    materialize: () => materializeOpenAIResponsesPayload(payload, projectionsByItem),
  };
};

export const analyzeOpenAIResponsesAffinity = async (
  payload: CanonicalOpenAIResponsesPayload,
  codec: Pick<AffinityCodec, 'unwrap'>,
): Promise<AffinityRequestAnalysis<CanonicalOpenAIResponsesPayload, AffinityCandidate>> => {
  const locations = await opaqueBlobLocations(payload.input, codec);
  const analysis = analyzeOpenAIResponsesRequest(payload.input, locations);
  return defineAffinityRequest(
    analysis.requiredTargets,
    candidate => evaluateOpenAIResponsesCandidate(payload, analysis, candidate),
  );
};
