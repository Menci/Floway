import { openaiResponsesBodySpace, openaiResponsesCompactSpace } from './facts.ts';
import { isOpenAIResponsesCompactShimItem } from './lib/compact.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import {
  affinityIdentityForCandidate,
  affinityIdentityOf,
  candidateSatisfiesAffinityIdentity,
  defineAffinityRequest,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  projectRequiredAffinityBlob,
  type AffinityCodec,
  type AffinityEgressOptions,
  type AffinityIdentity,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
  type OptionalAffinityBlobProjection,
} from '../common/affinity.ts';
import {
  ok,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesOutputReasoning,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { StreamWrapperScope, UpstreamStreamError } from '@floway-dev/upstream';

interface OpenAIResponsesBlobLocation {
  readonly itemIndex: number;
  readonly slot: string;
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
  codec: AffinityCodec,
): Promise<OpenAIResponsesBlobLocation[]> => {
  const locations: OpenAIResponsesBlobLocation[] = [];
  for (const [itemIndex, item] of items.entries()) {
    const topLevel = (item as { encrypted_content?: unknown }).encrypted_content;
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
    if (item.type !== 'agent_message' || !Array.isArray(item.content)) continue;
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
      const requiredBlob = blobRequiresOriginalTarget(item, location.decoded);
      if (location.decoded.kind === 'owned') {
        latestOwnedTarget = affinityIdentityOf(location.decoded);
        if (requiredBlob) requiredTargets.push(latestOwnedTarget);
      }
      return { ...location, required: requiredBlob };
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

const materializeOpenAIResponsesPayload = (
  payload: CanonicalOpenAIResponsesPayload,
  projectionsByItem: ReadonlyMap<number, readonly OpenAIResponsesBlobCandidateProjection[] | null>,
): CanonicalOpenAIResponsesPayload => {
  if (projectionsByItem.size === 0) return payload;
  const input = payload.input.flatMap((item, itemIndex): CanonicalOpenAIResponsesInputItem[] => {
    const projections = projectionsByItem.get(itemIndex);
    if (projections === undefined) return [item];
    if (projections === null) return [];

    const replacement = { ...item } as CanonicalOpenAIResponsesInputItem & Record<string, unknown>;
    for (const { location, projection } of projections) {
      if (location.contentIndex !== undefined) continue;
      if (projection.kind === 'preserve') replacement[location.slot] = projection.value;
      else delete replacement[location.slot];
    }

    if (item.type === 'agent_message' && Array.isArray(item.content)) {
      const nested = new Map(projections.flatMap(projection =>
        projection.location.contentIndex === undefined
          ? []
          : [[projection.location.contentIndex, projection] as const]));
      if (nested.size > 0) {
        const agentMessage = replacement as Extract<CanonicalOpenAIResponsesInputItem, { type: 'agent_message' }>;
        agentMessage.content = agentMessage.content.flatMap((content, contentIndex) => {
          const projected = nested.get(contentIndex);
          if (projected === undefined) return [content];
          return projected.projection.kind === 'preserve'
            ? [{ ...content, encrypted_content: projected.projection.value }]
            : [];
        });
      }
    }

    return [replacement];
  });
  return { ...payload, input };
};

const evaluateOpenAIResponsesCandidate = (
  payload: CanonicalOpenAIResponsesPayload,
  analysis: OpenAIResponsesRequestAnalysis,
  candidate: GatewayModelCandidate,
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
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<CanonicalOpenAIResponsesPayload>> => {
  const locations = await opaqueBlobLocations(payload.input, codec);
  const analysis = analyzeOpenAIResponsesRequest(payload.input, locations);
  return defineAffinityRequest(
    analysis.requiredTargets,
    candidate => evaluateOpenAIResponsesCandidate(payload, analysis, candidate),
  );
};

// --- Egress sidecar stamping ---

const opaqueSlots = (item: OpenAIResponsesOutputItemEx): Array<{ key: string; value: string }> => {
  const slots: Array<{ key: string; value: string }> = [];
  const record = item as unknown as Record<string, unknown>;
  if (typeof record.encrypted_content === 'string' && !isOpenAIResponsesCompactShimItem(item)) {
    slots.push({ key: 'encrypted_content', value: record.encrypted_content });
  }
  if (item.type === 'program' && typeof item.fingerprint === 'string') {
    slots.push({ key: 'fingerprint', value: item.fingerprint });
  }
  if (item.type === 'agent_message' && Array.isArray(item.content)) {
    item.content.forEach((content, index) => {
      if (content.type === 'encrypted_content' && typeof content.encrypted_content === 'string') {
        slots.push({ key: `content.${index}.encrypted_content`, value: content.encrypted_content });
      }
    });
  }
  return slots;
};

const replaceOpaqueSlots = (
  item: OpenAIResponsesOutputItemEx,
  replacements: ReadonlyMap<string, string>,
): OpenAIResponsesOutputItemEx => {
  const topLevel = Object.fromEntries([...replacements].filter(([key]) => !key.startsWith('content.')));
  const content = item.type === 'agent_message' && Array.isArray(item.content)
    ? item.content.map((part, index) => {
        const replacement = replacements.get(`content.${index}.encrypted_content`);
        return replacement === undefined ? part : { ...part, encrypted_content: replacement };
      })
    : undefined;
  return {
    ...item,
    ...topLevel,
    ...(content !== undefined ? { content } : {}),
  } as OpenAIResponsesOutputItemEx;
};

const canCarryAffinity = (item: OpenAIResponsesOutputItemEx): boolean =>
  !isOpenAIResponsesCompactShimItem(item)
  && ['reasoning', 'compaction', 'compaction_summary', 'context_compaction', 'agent_message', 'program'].includes(item.type);

const addSequenceOffset = <T extends OpenAIResponsesStreamEventEx>(event: T, offset: number): T =>
  event.sequence_number === undefined ? event : { ...event, sequence_number: event.sequence_number + offset };

interface SyntheticPrefix {
  readonly originalOutputIndex: number;
  readonly item: OpenAIResponsesOutputReasoning;
}

const createNaturalItemWrapper = (options: AffinityEgressOptions) => {
  const wrapped = new Map<string, Promise<string>>();

  const wrapItem = async (
    item: OpenAIResponsesOutputItemEx,
    outputIndex: number,
  ): Promise<OpenAIResponsesOutputItemEx> => {
    const replacements = new Map<string, string>();
    await Promise.all(opaqueSlots(item).map(async slot => {
      const cacheKey = `${outputIndex}\0${slot.key}\0${slot.value}`;
      let replacement = wrapped.get(cacheKey);
      if (replacement === undefined) {
        replacement = options.codec.wrap(slot.value, options.affinity, carrierDomain(item.type, slot.key));
        wrapped.set(cacheKey, replacement);
      }
      replacements.set(slot.key, await replacement);
    }));
    return replacements.size === 0 ? item : replaceOpaqueSlots(item, replacements);
  };

  const wrapResult = async (response: OpenAIResponsesResultEx): Promise<OpenAIResponsesResultEx> => ({
    ...response,
    output: await Promise.all(response.output.map(async (item, index) => await wrapItem(item, index))),
  });

  return { wrapItem, wrapResult };
};

export const wrapOpenAIResponsesAffinityStream = (
  scope: StreamWrapperScope,
  source: ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError>,
  options: AffinityEgressOptions,
): ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError> =>
  scope.wrapStream(source, cursor =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
      const { wrapItem, wrapResult } = createNaturalItemWrapper(options);
      const syntheticCarriers = new Map<string, Promise<string>>();
      let firstItem: { readonly outputIndex: number; readonly canCarry: boolean } | undefined;
      let prefix: SyntheticPrefix | undefined;
      let sequenceOffset = 0;

      const outputIndexOffset = (outputIndex: number): number =>
        prefix !== undefined && outputIndex >= prefix.originalOutputIndex ? 1 : 0;

      const shifted = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
        const outputShifted = prefix !== undefined && 'output_index' in event
          ? { ...event, output_index: event.output_index + outputIndexOffset(event.output_index) } as OpenAIResponsesStreamEventEx
          : event;
        return addSequenceOffset(outputShifted, sequenceOffset);
      };

      const ensureItemCarrier = async (
        item: OpenAIResponsesOutputItemEx,
        outputIndex: number,
      ): Promise<OpenAIResponsesOutputItemEx> => {
        if (opaqueSlots(item).length > 0) return item;
        if (!canCarryAffinity(item)) {
          throw new Error(`OpenAI Responses item type ${item.type} cannot carry affinity`);
        }

        if (item.type === 'program') {
          const slot = 'fingerprint';
          const cacheKey = `${outputIndex}\0${slot}`;
          let fingerprint = syntheticCarriers.get(cacheKey);
          if (fingerprint === undefined) {
            fingerprint = options.codec.wrap(undefined, options.affinity, carrierDomain(item.type, slot));
            syntheticCarriers.set(cacheKey, fingerprint);
          }
          return { ...item, fingerprint: await fingerprint };
        }
        if (item.type === 'agent_message' && Array.isArray(item.content)) {
          const slot = `content.${item.content.length}.encrypted_content`;
          const cacheKey = `${outputIndex}\0${slot}`;
          let encrypted = syntheticCarriers.get(cacheKey);
          if (encrypted === undefined) {
            encrypted = options.codec.wrap(undefined, options.affinity, carrierDomain(item.type, slot));
            syntheticCarriers.set(cacheKey, encrypted);
          }
          return {
            ...item,
            content: [...item.content, { type: 'encrypted_content', encrypted_content: await encrypted }],
          };
        }

        const slot = 'encrypted_content';
        const cacheKey = `${outputIndex}\0${slot}`;
        let encrypted = syntheticCarriers.get(cacheKey);
        if (encrypted === undefined) {
          encrypted = options.codec.wrap(undefined, options.affinity, carrierDomain(item.type, slot));
          syntheticCarriers.set(cacheKey, encrypted);
        }
        return { ...item, encrypted_content: await encrypted } as OpenAIResponsesOutputItemEx;
      };

      const insertPrefix = async function* (
        originalOutputIndex: number,
        sequenceNumber: number | undefined,
      ): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        if (prefix !== undefined) return;
        const added: OpenAIResponsesOutputReasoning = {
          type: 'reasoning',
          id: createRandomOpenAIResponsesItemId('reasoning'),
          summary: [],
        };
        const item: OpenAIResponsesOutputReasoning = {
          ...added,
          encrypted_content: await options.codec.wrap(
            undefined,
            options.affinity,
            carrierDomain('reasoning', 'encrypted_content'),
            { syntheticItem: true },
          ),
        };
        prefix = { originalOutputIndex, item };

        const addedSequence = sequenceNumber === undefined ? undefined : sequenceNumber + sequenceOffset;
        sequenceOffset += 1;
        yield ok({
          type: 'response.output_item.added',
          output_index: prefix.originalOutputIndex,
          item: added,
          ...(addedSequence !== undefined ? { sequence_number: addedSequence } : {}),
        });

        const doneSequence = sequenceNumber === undefined ? undefined : sequenceNumber + sequenceOffset;
        sequenceOffset += 1;
        yield ok({
          type: 'response.output_item.done',
          output_index: prefix.originalOutputIndex,
          item,
          ...(doneSequence !== undefined ? { sequence_number: doneSequence } : {}),
        });
      };

      const rewriteResponse = async (
        response: OpenAIResponsesResultEx,
        synthesizeFirst: boolean,
      ): Promise<OpenAIResponsesResultEx> => {
        let output = response.output;
        if (synthesizeFirst && firstItem?.canCarry) {
          const firstOutputIndex = firstItem.outputIndex;
          output = await Promise.all(output.map(async (item, index) =>
            index === firstOutputIndex ? await ensureItemCarrier(item, index) : item));
        }
        if (prefix === undefined) return { ...response, output };
        return {
          ...response,
          output: [
            ...output.slice(0, prefix.originalOutputIndex),
            prefix.item,
            ...output.slice(prefix.originalOutputIndex),
          ],
        };
      };

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          const rawEvent = item.value;

          if (rawEvent.type === 'response.output_item.added') {
            const natural = { ...rawEvent, item: await wrapItem(rawEvent.item, rawEvent.output_index) };
            if (firstItem === undefined) {
              firstItem = { outputIndex: natural.output_index, canCarry: canCarryAffinity(natural.item) };
              if (!firstItem.canCarry) yield* insertPrefix(natural.output_index, natural.sequence_number);
            }
            yield ok(shifted(natural));
            continue;
          }

          if (rawEvent.type === 'response.output_item.done') {
            const natural = { ...rawEvent, item: await wrapItem(rawEvent.item, rawEvent.output_index) };
            if (firstItem === undefined) {
              firstItem = { outputIndex: natural.output_index, canCarry: canCarryAffinity(natural.item) };
              if (!firstItem.canCarry) yield* insertPrefix(natural.output_index, natural.sequence_number);
            }
            const stampedItem = firstItem.canCarry && natural.output_index === firstItem.outputIndex
              ? await ensureItemCarrier(natural.item, natural.output_index)
              : natural.item;
            yield ok(shifted({ ...natural, item: stampedItem }));
            continue;
          }

          if (rawEvent.type === 'response.completed' || rawEvent.type === 'response.incomplete') {
            const naturalResponse = await wrapResult(rawEvent.response);
            if (firstItem === undefined) {
              const first = naturalResponse.output[0];
              firstItem = first === undefined ? undefined : { outputIndex: 0, canCarry: canCarryAffinity(first) };
              if (!firstItem?.canCarry) yield* insertPrefix(0, rawEvent.sequence_number);
            }
            const response = await rewriteResponse(naturalResponse, true);
            yield ok(addSequenceOffset({ ...rawEvent, response }, sequenceOffset));
            continue;
          }

          if (rawEvent.type === 'response.queued') {
            const naturalResponse = await wrapResult(rawEvent.response);
            const response = await rewriteResponse(naturalResponse, false);
            yield ok(addSequenceOffset({ ...rawEvent, response }, sequenceOffset));
            continue;
          }

          if (rawEvent.type === 'response.created' || rawEvent.type === 'response.in_progress') {
            const naturalResponse = await wrapResult(rawEvent.response);
            if (firstItem === undefined && naturalResponse.output[0] !== undefined) {
              firstItem = { outputIndex: 0, canCarry: canCarryAffinity(naturalResponse.output[0]) };
              if (!firstItem.canCarry) yield* insertPrefix(0, rawEvent.sequence_number);
            }
            const response = await rewriteResponse(naturalResponse, false);
            yield ok(addSequenceOffset({ ...rawEvent, response }, sequenceOffset));
            continue;
          }

          if (rawEvent.type === 'response.failed') {
            const naturalResponse = await wrapResult(rawEvent.response);
            const response = await rewriteResponse(naturalResponse, false);
            yield ok(addSequenceOffset({ ...rawEvent, response }, sequenceOffset));
            continue;
          }

          yield ok(shifted(rawEvent));
        }
      } finally {
        cursor.discard();
      }
    })());

export const applyOpenAIResponsesAffinityToCompaction = async (
  result: OpenAIResponsesCompactionResultEx,
  options: AffinityEgressOptions,
): Promise<OpenAIResponsesCompactionResultEx> => {
  const { wrapItem } = createNaturalItemWrapper(options);
  const output = await Promise.all(
    result.output.map(async (item, index) => await wrapItem(item as OpenAIResponsesOutputItemEx, index)),
  );
  const first = output[0];
  if (first !== undefined && canCarryAffinity(first)) {
    if (opaqueSlots(first).length === 0) {
      const slot = first.type === 'program'
        ? 'fingerprint'
        : first.type === 'agent_message'
          ? `content.${first.content.length}.encrypted_content`
          : 'encrypted_content';
      const wrapped = await options.codec.wrap(undefined, options.affinity, carrierDomain(first.type, slot));
      if (first.type === 'program') {
        output[0] = { ...first, fingerprint: wrapped };
      } else if (first.type === 'agent_message') {
        output[0] = {
          ...first,
          content: [...first.content, { type: 'encrypted_content', encrypted_content: wrapped }],
        };
      } else {
        output[0] = { ...first, encrypted_content: wrapped } as OpenAIResponsesOutputItemEx;
      }
    }
    return { ...result, output };
  }

  const syntheticReasoning: OpenAIResponsesOutputReasoning = {
    type: 'reasoning',
    id: createRandomOpenAIResponsesItemId('reasoning'),
    summary: [],
    encrypted_content: await options.codec.wrap(
      undefined,
      options.affinity,
      carrierDomain('reasoning', 'encrypted_content'),
      { syntheticItem: true },
    ),
  };
  return {
    ...result,
    output: [syntheticReasoning, ...output],
  };
};

export const openaiResponsesAffinityEgressStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:affinity-egress',
  through: {
    request: {
      needs: {
        candidate: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentityForCandidate(facts.candidate),
    };
    return {
      ...answer,
      outcome: {
        kind: 'stream',
        stream: wrapOpenAIResponsesAffinityStream(scope, answer.outcome.stream, options),
      },
    };
  },
});

export const openaiResponsesCompactAffinityEgressStage = openaiResponsesCompactSpace.defineStage({
  name: 'openai-responses:compact:affinity-egress',
  through: {
    request: {
      needs: {
        candidate: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'result') return answer;
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentityForCandidate(facts.candidate),
    };
    return {
      ...answer,
      outcome: {
        kind: 'result',
        value: await applyOpenAIResponsesAffinityToCompaction(answer.outcome.value, options),
      },
    };
  },
});
