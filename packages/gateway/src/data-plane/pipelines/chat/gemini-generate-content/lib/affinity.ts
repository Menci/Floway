import {
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../../common/index.ts';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

interface GeminiGenerateContentBlobLocation {
  readonly contentIndex: number;
  readonly partIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

const hasPartContent = (part: GeminiGenerateContentPart): boolean => {
  const { text, thought: _thought, thoughtSignature: _signature, ...data } = part;
  return (typeof text === 'string' && text.length > 0) || Object.keys(data).length > 0;
};

export const analyzeGeminiGenerateContentAffinity = async (
  payload: GeminiGenerateContentPayload,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<GeminiGenerateContentPayload>> => {
  const locations: GeminiGenerateContentBlobLocation[] = [];
  for (const [contentIndex, content] of (payload.contents ?? []).entries()) {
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

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => payload,
    }));
  }

  const locationsByContent = Map.groupBy(locations, location => location.contentIndex);
  return defineAffinityRequest([], candidate => {
    const contents = [...locationsByContent].map(([contentIndex, contentLocations]) => {
      const projections = new Map(
        contentLocations.map(({ partIndex, decoded }) => [partIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      const dropped = incompatibleReasoningParts(
        payload.contents[contentIndex]!.parts!,
        projections,
        part => part.thought === true && part.functionCall === undefined && part.functionResponse === undefined,
      );
      return { contentIndex, projections, dropped };
    });
    const contentPlan = new Map(contents.map(entry => [entry.contentIndex, entry]));
    const projections = contents.flatMap(content => [...content.projections.values()]);

    return {
      kind: 'accepted',
      degrades: contents.some(content => content.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      materialize: () => {
        const nextContents: GeminiGenerateContentContent[] = [];
        for (const [contentIndex, content] of payload.contents.entries()) {
          const plan = contentPlan.get(contentIndex);
          if (plan === undefined || content.parts === undefined) {
            nextContents.push(content);
            continue;
          }
          const nextParts = content.parts.flatMap((part, partIndex) => {
            if (plan.dropped.has(partIndex)) return [];
            const projection = plan.projections.get(partIndex);
            if (projection === undefined) return [part];
            if (projection.kind === 'preserve') return [{ ...part, thoughtSignature: projection.value }];
            const { thoughtSignature: _signature, ...replacement } = part;
            return hasPartContent(replacement) ? [replacement] : [];
          });
          if (nextParts.length > 0) {
            nextContents.push({ ...content, parts: nextParts });
          }
        }
        return { ...payload, contents: nextContents };
      },
    };
  });
};
