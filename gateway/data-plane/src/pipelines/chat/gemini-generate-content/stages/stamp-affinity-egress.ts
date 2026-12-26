import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import {
  geminiGenerateContentTargetPicker,
  isGeminiOpenAIImageTarget,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  ok,
  required,
  service,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import { captureExtras } from '@floway-dev/protocols/common';
import {
  GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS,
  GEMINI_GENERATE_CONTENT_RESULT_KEYS,
  isGeminiGenerateContentErrorEvent,
  mergeGeminiGenerateContentLogprobsResult,
  type GeminiGenerateContentCandidate as WireCandidate,
  type GeminiGenerateContentContent,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentResult as WireResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

interface GeminiGenerateContentCandidateWithParts extends WireCandidate {
  index: number;
  content: GeminiGenerateContentContent & { parts: GeminiGenerateContentPart[] };
}

interface GeminiGenerateContentResult extends Omit<WireResult, 'candidates'> {
  candidates?: Array<WireCandidate & { index: number }>;
}

// Gemini generateContent pays one upstream event of TTFT/inter-event latency. Within one event
// repeated snapshots collapse to one signature on the element's first
// content-bearing Part; across events the window can move a late signature
// back only onto the immediately preceding buffered chunk.
// Repeating synthetic then natural signatures is unsafe: Vercel and Google ADK
// retain the metadata captured when a streamed function call starts, while
// LangChain Python concatenates same-index strings.
// https://github.com/vercel/ai/blob/2c080eae3da9294d992cae5df22c2d7e1d38b571/packages/google/src/google-language-model.ts#L638-L668
// https://github.com/google/adk-js/blob/ca2209b68c2fee3c84ea7d90e050ca2fe9951193/core/src/utils/streaming_utils.ts#L201-L215
// https://github.com/langchain-ai/langchain/blob/7bf8fe22163e5dadce365169e2df6b91233de9c4/libs/core/langchain_core/utils/_merge.py#L6-L70
// https://github.com/googleapis/go-genai/blob/dc282483e1a68eaeb64faa9fa9877dd4a7ad1887/chats.go#L49-L75
const wrapGeminiGenerateContentAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<GeminiGenerateContentStreamEvent, OperationStreamError>,
  options: AffinityEgressOptions,
): Stream<GeminiGenerateContentStreamEvent, OperationStreamError> =>
  createStream(scope, producer => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
    const reader = producer.open(source);
    const anchoredCandidates = new Set<number>();
    const suppressedEvents = new WeakSet<GeminiGenerateContentResult>();
    let pending: GeminiGenerateContentResult | undefined;

    let terminated = false;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          if (!terminated && pending !== undefined) {
            const wrapped = await wrapGeminiGenerateContentEventAffinity(
              pending,
              undefined,
              anchoredCandidates,
              suppressedEvents,
              options,
              false,
            );
            if (!suppressedEvents.has(wrapped)) yield ok(wrapped);
            pending = undefined;
          }
          if (!terminated) yield item;
          return;
        }

        if (terminated) continue;

        if (isGeminiGenerateContentErrorEvent(item.value)) {
          if (pending !== undefined) {
            const wrapped = await wrapGeminiGenerateContentEventAffinity(
              pending,
              undefined,
              anchoredCandidates,
              suppressedEvents,
              options,
              false,
            );
            if (!suppressedEvents.has(wrapped)) yield ok(wrapped);
            pending = undefined;
          }
          terminated = true;
          yield item;
          continue;
        }

        const next = cloneGeminiGenerateContentEvent(item.value);
        if (pending !== undefined) {
          const wrapped = await wrapGeminiGenerateContentEventAffinity(
            pending,
            next,
            anchoredCandidates,
            suppressedEvents,
            options,
            false,
          );
          if (!suppressedEvents.has(wrapped)) yield ok(wrapped);
        }
        pending = next;
      }

      if (producer.signal.aborted) return;
      if (pending !== undefined) {
        const wrapped = await wrapGeminiGenerateContentEventAffinity(
          pending,
          undefined,
          anchoredCandidates,
          suppressedEvents,
          options,
          true,
        );
        if (!suppressedEvents.has(wrapped)) yield ok(wrapped);
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [source] });

const cloneGeminiGenerateContentEvent = (event: WireResult): GeminiGenerateContentResult => {
  const { candidates, ...rest } = event;
  return {
    ...rest,
    ...(candidates === undefined
      ? {}
      : {
          candidates: candidates.map(candidate => {
            const index = candidate.index === undefined ? 0 : readSafeJsonInteger(candidate.index);
            if (index === undefined || index < 0) throw new RangeError(`Invalid Gemini candidate index: ${String(candidate.index)}`);
            return {
              ...candidate,
              index,
              ...(candidate.content === undefined
                ? {}
                : {
                    content: {
                      ...candidate.content,
                      ...(candidate.content.parts === undefined
                        ? {}
                        : { parts: candidate.content.parts.map(part => ({ ...part })) }),
                    },
                  }),
            };
          }),
        }),
  };
};

const hasContentParts = (
  candidate: WireCandidate & { index: number },
): candidate is GeminiGenerateContentCandidateWithParts => candidate.content?.parts !== undefined;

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
      (entry): entry is GeminiGenerateContentCandidateWithParts => entry.index === candidate.index && hasContentParts(entry),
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

const normalizeElementSignatures = (candidate: GeminiGenerateContentCandidateWithParts): void => {
  const parts = candidate.content.parts;
  const signatureParts = new Set(parts.filter(part => part.thoughtSignature !== undefined));
  for (const indexes of logicalElementGroups(parts)) normalizeElementSignature(parts, indexes);
  removeRelocatedSignatureParts(candidate, signatureParts);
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
  parts[targetIndex]!.thoughtSignature = signatures.at(-1)!;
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

const removeRelocatedSignatureParts = (
  candidate: GeminiGenerateContentCandidateWithParts,
  relocated: ReadonlySet<GeminiGenerateContentPart>,
  removedCandidates?: WeakSet<WireCandidate>,
): void => {
  candidate.content.parts = candidate.content.parts.filter(part =>
    !relocated.has(part) || hasPartContent(part) || part.thoughtSignature !== undefined);
  if (candidate.content.parts.length === 0) removedCandidates?.add(candidate);
};

const hasPartContent = (part: GeminiGenerateContentPart): boolean => {
  const { text, thought: _thought, thoughtSignature: _signature, ...data } = part;
  return (typeof text === 'string' && text.length > 0) || Object.keys(data).length > 0;
};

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
  const flush = (): void => {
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

const mergeEventMetadata = (
  earlier: GeminiGenerateContentResult,
  later: GeminiGenerateContentResult,
  target: GeminiGenerateContentResult,
): void => {
  const extras: Record<string, unknown> = {};
  captureExtras(earlier, GEMINI_GENERATE_CONTENT_RESULT_KEYS, extras);
  captureExtras(later, GEMINI_GENERATE_CONTENT_RESULT_KEYS, extras);
  const known: Record<string, unknown> = {};
  for (const key of GEMINI_GENERATE_CONTENT_RESULT_KEYS) {
    if (key === 'candidates') continue;
    const value = later[key] ?? earlier[key];
    if (value !== undefined) known[key] = value;
  }
  for (const key of Object.keys(target)) {
    if (key !== 'candidates') Reflect.deleteProperty(target, key);
  }
  Object.assign(target, known, extras);
};

const clearEventMetadata = (event: GeminiGenerateContentResult): void => {
  for (const key of Object.keys(event)) {
    if (key !== 'candidates') Reflect.deleteProperty(event, key);
  }
};

const mergeCandidateExtras = (
  earlier: GeminiGenerateContentCandidateWithParts,
  later: GeminiGenerateContentCandidateWithParts,
  target: GeminiGenerateContentCandidateWithParts,
): void => {
  const extras: Record<string, unknown> = {};
  captureExtras(earlier, GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS, extras);
  captureExtras(later, GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS, extras);
  for (const key of Object.keys(target)) {
    if (!GEMINI_GENERATE_CONTENT_CANDIDATE_KEYS.has(key as keyof GeminiGenerateContentCandidateWithParts)) {
      Reflect.deleteProperty(target, key);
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
  if (next.content.role === undefined && current.content.role !== undefined) {
    next.content.role = current.content.role;
  }
};

export const stampGeminiGenerateContentAffinityEgressStage = defineStep({
  name: 'gateway:gemini-generate-content:stamp-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const targetApi = geminiGenerateContentTargetPicker.pick(req.model, req.payload);
    if (isGeminiOpenAIImageTarget(targetApi)) return res;

    const { head, body } = res.response.value;
    const wrapped = wrapGeminiGenerateContentAffinityEgress(scope, body, {
      codec: affinityCodecFor(scope.services.auth),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
    });
    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
