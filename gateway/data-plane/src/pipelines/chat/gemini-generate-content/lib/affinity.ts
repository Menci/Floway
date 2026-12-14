import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  hasOpaqueBlobAffinity,
  incompatibleReasoningParts,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  toOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from '../../common/index.ts';
import {
  isTextValue,
  isTextValueNonEmpty,
  type TextValue,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

interface GeminiGenerateContentBlobLocation {
  readonly contentIndex: number;
  readonly partIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

const hasPartContent = (part: GeminiGenerateContentPart<TextValue>): boolean => {
  const { text, thought: _thought, thoughtSignature: _signature, ...data } = part;
  return (isTextValue(text) && isTextValueNonEmpty(text)) || Object.keys(data).length > 0;
};

export const unwrapGeminiGenerateContentAffinity = async <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<GeminiGenerateContentPayload<TText>>> => {
  const locations: GeminiGenerateContentBlobLocation[] = [];
  let hasOwned = false;

  for (const [contentIndex, content] of (payload.contents ?? []).entries()) {
    if (content.role !== 'model') continue;
    for (const [partIndex, part] of (content.parts ?? []).entries()) {
      if (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '') continue;
      const decoded = await codec.unwrap(part.thoughtSignature, 'gemini-generate-content.part.thoughtSignature');
      if (decoded.kind === 'owned') hasOwned = true;
      locations.push({ contentIndex, partIndex, decoded });
    }
  }

  if (!hasOwned) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const locationsByContent = Map.groupBy(locations, location => location.contentIndex);
  const ownedByContent = new Map<number, Map<number, Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>>>();
  for (const location of locations) {
    if (location.decoded.kind !== 'owned') continue;
    let map = ownedByContent.get(location.contentIndex);
    if (map === undefined) {
      map = new Map();
      ownedByContent.set(location.contentIndex, map);
    }
    map.set(location.partIndex, location.decoded);
  }

  const annotatedContents: GeminiGenerateContentContent<TText>[] = payload.contents.map((content, contentIndex) => {
    const ownedParts = ownedByContent.get(contentIndex);
    if (ownedParts === undefined || content.parts === undefined) return content;
    const nextParts = content.parts.map((part, partIndex): GeminiGenerateContentPart<TText> => {
      const decoded = ownedParts.get(partIndex);
      if (decoded === undefined) return part;
      return withOpaqueBlobAffinity(part, { thoughtSignature: toOpaqueBlobAffinity(decoded) });
    });
    return { ...content, parts: nextParts };
  });

  const analysis = defineAffinityAnalysis([], candidate => {
    const contents = [...locationsByContent].map(([contentIndex, contentLocations]) => {
      const projections = new Map(
        contentLocations.map(({ partIndex, decoded }) => [partIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      const dropped = incompatibleReasoningParts(
        payload.contents[contentIndex]!.parts!,
        projections,
        part => part.thought === true && part.functionCall === undefined && part.functionResponse === undefined,
      );
      return { projections, dropped };
    });
    const projections = contents.flatMap(content => [...content.projections.values()]);

    return {
      kind: 'accepted',
      degrades: contents.some(content => content.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
    };
  });

  return {
    payload: { ...payload, contents: annotatedContents },
    analysis,
  };
};

export const projectGeminiGenerateContentAffinityIngress = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayload<TText>,
  target: OpaqueBlobCompatibilityIdentity,
): GeminiGenerateContentPayload<TText> => {
  const hasAnnotated = (payload.contents ?? []).some(content =>
    content.role === 'model'
    && (content.parts ?? []).some(hasOpaqueBlobAffinity));
  if (!hasAnnotated) return payload;

  const nextContents: GeminiGenerateContentContent<TText>[] = [];
  for (const content of payload.contents) {
    if (
      content.role !== 'model'
      || !(content.parts?.some(hasOpaqueBlobAffinity))
    ) {
      nextContents.push(content);
      continue;
    }

    const projections = new Map<number, OpaqueBlobIngressAction>();
    for (const [partIndex, part] of content.parts.entries()) {
      const affinity = readOpaqueBlobAffinitySlots<'thoughtSignature'>(part)?.thoughtSignature;
      if (affinity !== undefined) {
        projections.set(partIndex, projectOpaqueBlobForTarget(affinity, target));
      } else if (typeof part.thoughtSignature === 'string' && part.thoughtSignature !== '') {
        projections.set(partIndex, { kind: 'preserve', value: part.thoughtSignature });
      }
    }

    const dropped = incompatibleReasoningParts(
      content.parts,
      projections,
      part => part.thought === true && part.functionCall === undefined && part.functionResponse === undefined,
    );
    const nextParts = content.parts.flatMap((part, partIndex): GeminiGenerateContentPart<TText>[] => {
      if (dropped.has(partIndex)) return [];
      const clean = stripOpaqueBlobAffinity(part);
      if (readOpaqueBlobAffinitySlots<'thoughtSignature'>(part)?.thoughtSignature === undefined) return [clean];
      const action = projections.get(partIndex)!;
      if (action.kind === 'preserve') return [{ ...clean, thoughtSignature: action.value }];
      const { thoughtSignature: _signature, ...replacement } = clean;
      return hasPartContent(replacement as GeminiGenerateContentPart<TText>)
        ? [replacement as GeminiGenerateContentPart<TText>]
        : [];
    });

    if (nextParts.length > 0) {
      nextContents.push({ ...content, parts: nextParts });
    }
  }

  return { ...payload, contents: nextContents };
};
