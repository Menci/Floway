import {
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityEgressOptions,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../../common/lib/round-trip.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result, StreamCursor } from '@floway-dev/pipeline';
import { captureExtras, type ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS,
  GEMINI_GENERATE_CONTENT_RESULT_KEYS,
  mergeGeminiGenerateContentLogprobsResult,
  type GeminiGenerateContentCandidate as WireCandidate,
  type GeminiGenerateContentContent,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentResult as WireResult,
  type GeminiGenerateContentStreamEvent,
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

  const locationsByContent = Map.groupBy(locations, location => location.contentIndex);
  return defineAffinityRequest([], candidate => {
    if (locations.length === 0) {
      return {
        kind: 'accepted',
        degrades: false,
        preferred: true,
        materialize: () => payload,
      };
    }

    const contentPlans = [...locationsByContent].map(([contentIndex, contentLocations]) => {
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
    const planByIndex = new Map(contentPlans.map(plan => [plan.contentIndex, plan]));
    const projections = contentPlans.flatMap(content => [...content.projections.values()]);

    return {
      kind: 'accepted',
      degrades: contentPlans.some(content => content.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      materialize: () => {
        if (payload.contents === undefined) return payload;
        // Rebuild only along changed content paths so untouched subtrees stay
        // shared by identity and `JSON.rawJSON` tokens survive intact.
        const nextContents: GeminiGenerateContentContent[] = [];
        for (const [contentIndex, content] of payload.contents.entries()) {
          const plan = planByIndex.get(contentIndex);
          if (plan === undefined) {
            nextContents.push(content);
            continue;
          }
          const nextParts = (content.parts ?? []).flatMap((part, partIndex): GeminiGenerateContentPart[] => {
            if (plan.dropped.has(partIndex)) return [];
            const projection = plan.projections.get(partIndex);
            if (projection === undefined) return [part];
            if (projection.kind === 'preserve') return [{ ...part, thoughtSignature: projection.value }];
            const { thoughtSignature: _signature, ...replacement } = part;
            return hasPartContent(replacement as GeminiGenerateContentPart)
              ? [replacement as GeminiGenerateContentPart]
              : [];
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

// --- Egress affinity wrapping ---

interface GeminiGenerateContentCandidateWithParts extends WireCandidate {
  index: number;
  content: GeminiGenerateContentContent & { parts: GeminiGenerateContentPart[] };
}

interface GeminiGenerateContentResult extends Omit<WireResult, 'candidates'> {
  candidates?: Array<WireCandidate & { index: number }>;
}

const cloneGeminiGenerateContentEvent = (event: WireResult): GeminiGenerateContentResult => {
  const { candidates, ...rest } = event;
  return {
    ...rest,
    ...(candidates === undefined ? {} : {
      candidates: candidates.map(candidate => ({
        ...candidate,
        index: candidate.index ?? 0,
        ...(candidate.content === undefined ? {} : {
          content: {
            ...candidate.content,
            ...(candidate.content.parts === undefined ? {} : {
              parts: candidate.content.parts.map(part => ({ ...part })),
            }),
          },
        }),
      })),
    }),
  };
};

const hasContentParts = (
  candidate: WireCandidate & { index: number },
): candidate is GeminiGenerateContentCandidateWithParts => candidate.content?.parts !== undefined;

const sameLogicalElement = (left: GeminiGenerateContentPart, right: GeminiGenerateContentPart): boolean => {
  if (left.text !== undefined || right.text !== undefined) {
    return left.text !== undefined && right.text !== undefined && (left.thought === true) === (right.thought === true);
  }
  if (left.functionCall !== undefined || right.functionCall !== undefined) {
    if (left.functionCall === undefined || right.functionCall === undefined) return false;
    if (left.functionCall.id !== undefined && right.functionCall.id !== undefined) {
      return left.functionCall.id === right.functionCall.id;
    }
    return false;
  }
  return false;
};

const logicalElementGroups = (parts: readonly GeminiGenerateContentPart[]): number[][] => {
  const groups: number[][] = [];
  let indexes: number[] = [];
  let previousContent: GeminiGenerateContentPart | undefined;
  const flush = () => {
    if (indexes.length > 0) groups.push(indexes);
    indexes = [];
    previousContent = undefined;
  };
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (!hasPartContent(part)) {
      if (part.thoughtSignature !== undefined) indexes.push(index);
      continue;
    }
    if (previousContent !== undefined && !sameLogicalElement(previousContent, part)) flush();
    indexes.push(index);
    previousContent = part;
  }
  flush();
  return groups;
};

const firstElementIndexes = (parts: readonly GeminiGenerateContentPart[]): number[] =>
  logicalElementGroups(parts).find(indexes => indexes.some(index => hasPartContent(parts[index]!))) ?? [];

const firstContentIndexOfLastElement = (parts: readonly GeminiGenerateContentPart[]): number | undefined =>
  logicalElementGroups(parts)
    .findLast(indexes => indexes.some(index => hasPartContent(parts[index]!)))
    ?.find(index => hasPartContent(parts[index]!));

const firstContentPart = (parts: readonly GeminiGenerateContentPart[]): GeminiGenerateContentPart | undefined =>
  parts.find(hasPartContent);

const removeRelocatedSignatureParts = (
  candidate: GeminiGenerateContentCandidateWithParts,
  relocated: ReadonlySet<GeminiGenerateContentPart>,
  removedCandidates?: WeakSet<WireCandidate>,
): void => {
  candidate.content.parts = candidate.content.parts.filter(part =>
    !relocated.has(part) || hasPartContent(part) || part.thoughtSignature !== undefined);
  if (candidate.content.parts.length === 0) removedCandidates?.add(candidate);
};

const normalizeElementSignature = (parts: GeminiGenerateContentPart[], indexes: readonly number[]): void => {
  const signatures = indexes.flatMap(index => {
    const signature = parts[index]!.thoughtSignature;
    return signature === undefined ? [] : [signature];
  });
  if (signatures.length === 0) return;
  const targetIndex = indexes.find(index => hasPartContent(parts[index]!)) ?? indexes.at(-1);
  if (targetIndex === undefined) throw new Error('Gemini generateContent signature group has no target Part');
  for (const index of indexes) delete parts[index]!.thoughtSignature;
  parts[targetIndex]!.thoughtSignature = signatures[signatures.length - 1]!;
};

const normalizeElementSignatures = (candidate: GeminiGenerateContentCandidateWithParts): void => {
  const parts = candidate.content.parts;
  const signatureParts = new Set(parts.filter(part => part.thoughtSignature !== undefined));
  for (const indexes of logicalElementGroups(parts)) normalizeElementSignature(parts, indexes);
  removeRelocatedSignatureParts(candidate, signatureParts);
};

const mergeEventMetadata = (
  earlier: GeminiGenerateContentResult,
  later: GeminiGenerateContentResult,
  target: GeminiGenerateContentResult,
): void => {
  const extras: Record<string, unknown> = {};
  captureExtras(earlier as unknown as Record<string, unknown>, GEMINI_GENERATE_CONTENT_RESULT_KEYS, extras);
  captureExtras(later as unknown as Record<string, unknown>, GEMINI_GENERATE_CONTENT_RESULT_KEYS, extras);
  const known: Record<string, unknown> = {};
  for (const key of GEMINI_GENERATE_CONTENT_RESULT_KEYS) {
    if (key === 'candidates') continue;
    const value = later[key] ?? earlier[key];
    if (value !== undefined) known[key] = value;
  }
  for (const key of Object.keys(target)) if (key !== 'candidates') delete (target as Record<string, unknown>)[key];
  Object.assign(target, known, extras);
};

const clearEventMetadata = (event: GeminiGenerateContentResult): void => {
  for (const key of Object.keys(event)) if (key !== 'candidates') delete (event as Record<string, unknown>)[key];
};

const mergeCandidateExtras = (
  earlier: GeminiGenerateContentCandidateWithParts,
  later: GeminiGenerateContentCandidateWithParts,
  target: GeminiGenerateContentCandidateWithParts,
): void => {
  const extras: Record<string, unknown> = {};
  captureExtras(earlier as unknown as Record<string, unknown>, GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS, extras);
  captureExtras(later as unknown as Record<string, unknown>, GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS, extras);
  for (const key of Object.keys(target)) {
    if (!GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS.has(key as keyof GeminiGenerateContentCandidateWithParts)) {
      delete (target as unknown as Record<string, unknown>)[key];
    }
  }
  Object.assign(target, extras);
  const mergedLogprobs = mergeGeminiGenerateContentLogprobsResult(earlier.logprobsResult, later.logprobsResult);
  if (mergedLogprobs !== undefined) target.logprobsResult = mergedLogprobs;
};

const transferCandidateMetadata = (
  current: GeminiGenerateContentCandidateWithParts,
  next: GeminiGenerateContentCandidateWithParts,
): void => {
  mergeCandidateExtras(current, next, current);
  if (next.content.role !== undefined) current.content.role = next.content.role;
  if (next.finishReason !== undefined) current.finishReason = next.finishReason;
};

const transferCandidateMetadataForward = (
  current: GeminiGenerateContentCandidateWithParts,
  next: GeminiGenerateContentCandidateWithParts,
): void => {
  mergeCandidateExtras(current, next, next);
  if (next.content.role === undefined && current.content.role !== undefined) next.content.role = current.content.role;
};

const relocateSignatureOnlyForward = (
  current: GeminiGenerateContentCandidateWithParts,
  next: GeminiGenerateContentCandidateWithParts | undefined,
  removedCandidates: WeakSet<WireCandidate>,
): void => {
  if (
    next === undefined
    || current.finishReason !== undefined
    || current.content.parts.some(hasPartContent)
  ) return;
  const relocated = new Set(current.content.parts.filter(part => part.thoughtSignature !== undefined));
  const signature = relocated.values().next().value?.thoughtSignature;
  const targetIndex = firstElementIndexes(next.content.parts).find(index => hasPartContent(next.content.parts[index]!));
  if (signature === undefined || targetIndex === undefined) return;
  next.content.parts[targetIndex]!.thoughtSignature ??= signature;
  for (const part of relocated) delete part.thoughtSignature;
  removeRelocatedSignatureParts(current, relocated, removedCandidates);
  if (current.content.parts.length === 0) transferCandidateMetadataForward(current, next);
};

const relocateSignatureOnlyBackward = (
  current: GeminiGenerateContentCandidateWithParts,
  next: GeminiGenerateContentCandidateWithParts | undefined,
  removedCandidates: WeakSet<WireCandidate>,
): void => {
  if (
    next === undefined
    || current.finishReason !== undefined
    || next.content.parts.some(hasPartContent)
  ) return;
  const targetIndex = firstContentIndexOfLastElement(current.content.parts);
  if (targetIndex === undefined) return;
  const signatureOnly = next.content.parts.find(part => part.thoughtSignature !== undefined);
  if (signatureOnly?.thoughtSignature === undefined) return;

  current.content.parts[targetIndex] = {
    ...current.content.parts[targetIndex]!,
    thoughtSignature: signatureOnly.thoughtSignature,
  };
  delete signatureOnly.thoughtSignature;
  removeRelocatedSignatureParts(next, new Set([signatureOnly]), removedCandidates);
  if (next.content.parts.length === 0) {
    transferCandidateMetadata(current, next);
    delete next.finishReason;
  }
};

const relocateContinuationSignature = (
  current: GeminiGenerateContentCandidateWithParts,
  next: GeminiGenerateContentCandidateWithParts | undefined,
): void => {
  if (next === undefined || current.finishReason !== undefined) return;
  const targetIndex = firstContentIndexOfLastElement(current.content.parts);
  const nextPart = firstContentPart(next.content.parts);
  if (
    targetIndex === undefined
    || nextPart?.thoughtSignature === undefined
    || !sameLogicalElement(current.content.parts[targetIndex]!, nextPart)
  ) return;
  current.content.parts[targetIndex] = {
    ...current.content.parts[targetIndex]!,
    thoughtSignature: nextPart.thoughtSignature,
  };
  delete nextPart.thoughtSignature;
};

const wrapGeminiGenerateContentEventAffinity = async (
  current: GeminiGenerateContentResult,
  next: GeminiGenerateContentResult | undefined,
  anchoredCandidates: Set<number>,
  suppressedEvents: WeakSet<GeminiGenerateContentResult>,
  options: AffinityEgressOptions,
  successfulTerminalBoundary: boolean,
): Promise<GeminiGenerateContentResult> => {
  const currentHadCandidates = (current.candidates?.length ?? 0) > 0;
  const nextHadCandidates = (next?.candidates?.length ?? 0) > 0;
  const removedCandidates = new WeakSet<WireCandidate>();

  for (const candidate of current.candidates ?? []) {
    if (!hasContentParts(candidate)) continue;
    const nextCandidate = next?.candidates?.find(
      (item): item is GeminiGenerateContentCandidateWithParts => item.index === candidate.index && hasContentParts(item),
    );
    normalizeElementSignatures(candidate);
    if (nextCandidate !== undefined) normalizeElementSignatures(nextCandidate);
    relocateSignatureOnlyForward(candidate, nextCandidate, removedCandidates);
    relocateSignatureOnlyBackward(candidate, nextCandidate, removedCandidates);
    relocateContinuationSignature(candidate, nextCandidate);

    const firstIndexes = firstElementIndexes(candidate.content.parts);
    const firstHasNatural = firstIndexes.some(index => candidate.content.parts[index]!.thoughtSignature !== undefined);
    const signatureOnlyNatural = firstIndexes.length === 0
      && candidate.content.parts.some(part => part.thoughtSignature !== undefined);
    const firstContentIndex = firstIndexes.find(index => hasPartContent(candidate.content.parts[index]!));
    const lastFirstContentIndex = firstIndexes.findLast(index => hasPartContent(candidate.content.parts[index]!));
    const firstContent = lastFirstContentIndex === undefined ? undefined : candidate.content.parts[lastFirstContentIndex];
    const nextContent = nextCandidate === undefined ? undefined : firstContentPart(nextCandidate.content.parts);
    const continuesInNextEvent = firstContent !== undefined
      && nextContent !== undefined
      && sameLogicalElement(firstContent, nextContent);
    const startsAnotherElementInCurrentEvent = lastFirstContentIndex !== undefined
      && candidate.content.parts.slice(lastFirstContentIndex + 1).some(hasPartContent);
    const firstElementClosed = startsAnotherElementInCurrentEvent
      || candidate.finishReason !== undefined
      || (next !== undefined && nextCandidate === undefined)
      || (nextCandidate !== undefined && nextContent === undefined && !removedCandidates.has(nextCandidate))
      || (nextCandidate !== undefined && nextContent !== undefined && !continuesInNextEvent)
      || (next === undefined && successfulTerminalBoundary);

    for (const part of candidate.content.parts) {
      if (part.thoughtSignature === undefined) continue;
      part.thoughtSignature = await options.codec.wrap(
        part.thoughtSignature,
        options.affinity,
        'gemini-generate-content.part.thoughtSignature',
      );
    }

    if (anchoredCandidates.has(candidate.index)) continue;
    if (firstHasNatural || signatureOnlyNatural) {
      anchoredCandidates.add(candidate.index);
    } else if (firstContentIndex !== undefined && firstElementClosed) {
      candidate.content.parts[firstContentIndex] = {
        ...candidate.content.parts[firstContentIndex]!,
        thoughtSignature: await options.codec.wrap(
          undefined,
          options.affinity,
          'gemini-generate-content.part.thoughtSignature',
        ),
      };
      anchoredCandidates.add(candidate.index);
    } else if (candidate.finishReason !== undefined) {
      candidate.content.parts.push({
        thoughtSignature: await options.codec.wrap(
          undefined,
          options.affinity,
          'gemini-generate-content.part.thoughtSignature',
        ),
      });
      anchoredCandidates.add(candidate.index);
    }
  }

  if (next?.candidates !== undefined) {
    next.candidates = next.candidates.filter(candidate => !removedCandidates.has(candidate));
  }
  if (current.candidates !== undefined) {
    current.candidates = current.candidates.filter(candidate => !removedCandidates.has(candidate));
  }
  const currentEmptied = currentHadCandidates && current.candidates?.length === 0;
  const nextEmptied = nextHadCandidates && next?.candidates?.length === 0;
  if (currentEmptied && next !== undefined && !nextEmptied) {
    mergeEventMetadata(current, next, next);
    clearEventMetadata(current);
    suppressedEvents.add(current);
  } else if (nextEmptied && next !== undefined && !currentEmptied) {
    mergeEventMetadata(current, next, current);
    clearEventMetadata(next);
    suppressedEvents.add(next);
  }
  return current;
};

// Sliding 1-event lookahead window relocating late signature-only trailers onto
// content-bearing Parts for SDK compatibility.
// https://github.com/vercel/ai/blob/2c080eae3da9294d992cae5df22c2d7e1d38b571/packages/google/src/google-language-model.ts#L638-L668
// https://github.com/google/adk-js/blob/ca2209b68c2fee3c84ea7d90e050ca2fe9951193/core/src/utils/streaming_utils.ts#L201-L215
// https://github.com/googleapis/go-genai/blob/dc282483e1a68eaeb64faa9fa9877dd4a7ad1887/chats.go#L49-L75
export const wrapGeminiGenerateContentAffinityStream = async function* (
  cursor: StreamCursor<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>,
  options: AffinityEgressOptions,
): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown> {
  const anchoredCandidates = new Set<number>();
  const suppressedEvents = new WeakSet<GeminiGenerateContentResult>();
  let pending: GeminiGenerateContentResult | undefined;

  const flushPending = async (
    successfulTerminalBoundary: boolean,
  ): Promise<GeminiGenerateContentResult | null> => {
    if (pending === undefined) return null;
    const current = pending;
    pending = undefined;
    const wrapped = await wrapGeminiGenerateContentEventAffinity(
      current,
      undefined,
      anchoredCandidates,
      suppressedEvents,
      options,
      successfulTerminalBoundary,
    );
    return suppressedEvents.has(wrapped) ? null : wrapped;
  };

  try {
    while (true) {
      let step: IteratorResult<Result<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>>;
      try {
        step = await cursor.next();
      } catch (panic) {
        const flushed = await flushPending(false);
        if (flushed !== null) yield { ok: true, value: flushed };
        throw panic;
      }

      if (step.done) break;
      const item = step.value;
      if (!item.ok) {
        const flushed = await flushPending(false);
        if (flushed !== null) yield { ok: true, value: flushed };
        yield item;
        return;
      }

      if ('error' in item.value) {
        const flushed = await flushPending(false);
        if (flushed !== null) yield { ok: true, value: flushed };
        yield item;
        cursor.discard();
        return;
      }

      const next = cloneGeminiGenerateContentEvent(item.value);
      const current = pending;
      pending = next;
      if (current !== undefined) {
        const wrapped = await wrapGeminiGenerateContentEventAffinity(
          current,
          next,
          anchoredCandidates,
          suppressedEvents,
          options,
          false,
        );
        if (!suppressedEvents.has(wrapped)) {
          yield { ok: true, value: wrapped };
        }
      }
    }

    const flushed = await flushPending(true);
    if (flushed !== null) yield { ok: true, value: flushed };
  } finally {
    cursor.discard();
  }
};
