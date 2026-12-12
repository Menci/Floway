import { isOpenAIResponsesCompactShimItem } from './compact.ts';
import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  isIncompatibleAffinityProjection,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  toOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityEgressOptions,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from '../../common/index.ts';
import {
  affinityIdentityOf,
  candidateSatisfiesAffinityIdentity,
  projectRequiredAffinityBlob,
  type AffinityIdentity,
  type OptionalAffinityBlobProjection,
} from '../../common/lib/affinity.ts';
import {
  createStream,
  ok,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  OPAQUE_BLOB_AFFINITY,
  type OpaqueBlobAffinity,
  type OpaqueBlobAffinitySlots,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/protocols/common';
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
import type { OperationStreamError } from '@floway-dev/upstream';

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

type ResponsesTopLevelSlot = 'encrypted_content' | 'fingerprint';

type ResponsesItemWithAffinity = CanonicalOpenAIResponsesInputItem & {
  readonly [OPAQUE_BLOB_AFFINITY]?: OpaqueBlobAffinitySlots<ResponsesTopLevelSlot>;
};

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

const affinityRequiresOriginalTarget = (
  item: CanonicalOpenAIResponsesInputItem,
  affinity: OpaqueBlobAffinity,
): boolean =>
  item.type === 'compaction' || item.type === 'compaction_summary' || item.type === 'context_compaction'
    ? affinity.originalValue !== undefined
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

const evaluateOpenAIResponsesCandidateRanking = (
  analysis: OpenAIResponsesRequestAnalysis,
  candidate: GatewayModelCandidate,
) => {
  const unsatisfiedTargets: AffinityIdentity[] = [];
  const projectionsByItem = new Map<number, readonly OptionalAffinityBlobProjection[] | null>();
  let degrades = false;

  for (const item of analysis.items) {
    if (
      item.inheritedRequiredTarget !== undefined
      && !candidateSatisfiesAffinityIdentity(candidate, item.inheritedRequiredTarget)
    ) {
      unsatisfiedTargets.push(item.inheritedRequiredTarget);
    }

    const projections: OptionalAffinityBlobProjection[] = [];
    for (const blob of item.blobs) {
      const projection = blob.required
        ? projectRequiredAffinityBlob(blob.decoded, candidate)
        : projectOptionalAffinityBlob(blob.decoded, candidate);
      if (projection.kind === 'reject') {
        unsatisfiedTargets.push(projection.requiredTarget);
        continue;
      }
      if (!item.synthetic && projection.kind === 'remove') degrades ||= projection.degrades;
      projections.push(projection);
    }
    const dropsReasoning = item.type === 'reasoning'
      && projections.some(isIncompatibleAffinityProjection);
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
      return (projectionsByItem.get(item.itemIndex) ?? []).every(projection => projection.preferred);
    }),
  };
};

export const unwrapOpenAIResponsesAffinity = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'>,
>(
  payload: TPayload,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<TPayload>> => {
  const locations = await opaqueBlobLocations(payload.input, codec);
  const ownedLocations = locations.filter((location): location is OpenAIResponsesBlobLocation & {
    readonly decoded: Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>;
  } => location.decoded.kind === 'owned');

  if (ownedLocations.length === 0) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const ownedByItem = Map.groupBy(ownedLocations, location => location.itemIndex);
  const annotatedInput = payload.input.map((item, itemIndex): CanonicalOpenAIResponsesInputItem => {
    const itemOwned = ownedByItem.get(itemIndex);
    if (itemOwned === undefined) return item;

    const topLevelSlots: Partial<Record<ResponsesTopLevelSlot, OpaqueBlobAffinity>> = {};
    const contentSlots = new Map<number, OpaqueBlobAffinity>();
    for (const loc of itemOwned) {
      const affinity = toOpaqueBlobAffinity(loc.decoded);
      if (loc.contentIndex !== undefined) {
        contentSlots.set(loc.contentIndex, affinity);
      } else if (loc.slot === 'encrypted_content' || loc.slot === 'fingerprint') {
        topLevelSlots[loc.slot] = affinity;
      }
    }

    const nextItem: Record<string | symbol, unknown> = { ...item };
    if (Object.keys(topLevelSlots).length > 0) {
      nextItem[OPAQUE_BLOB_AFFINITY] = topLevelSlots;
    }
    if (contentSlots.size > 0 && item.type === 'agent_message' && Array.isArray(item.content)) {
      nextItem.content = item.content.map((content, contentIndex) => {
        const affinity = contentSlots.get(contentIndex);
        if (affinity === undefined) return content;
        return {
          ...content,
          [OPAQUE_BLOB_AFFINITY]: { encrypted_content: affinity },
        };
      });
    }
    return nextItem as unknown as CanonicalOpenAIResponsesInputItem;
  });

  const requestAnalysis = analyzeOpenAIResponsesRequest(payload.input, locations);
  return {
    payload: { ...payload, input: annotatedInput },
    analysis: defineAffinityAnalysis(
      requestAnalysis.requiredTargets,
      candidate => evaluateOpenAIResponsesCandidateRanking(requestAnalysis, candidate),
    ),
  };
};

const hasResponsesItemAffinityAnnotation = (item: CanonicalOpenAIResponsesInputItem): boolean => {
  if (OPAQUE_BLOB_AFFINITY in item) return true;
  if (item.type !== 'agent_message' || !Array.isArray(item.content)) return false;
  return item.content.some(content => OPAQUE_BLOB_AFFINITY in content);
};

export const projectOpenAIResponsesAffinityIngress = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'>,
>(
  payload: TPayload,
  target: OpaqueBlobCompatibilityIdentity,
): TPayload => {
  if (!payload.input.some(hasResponsesItemAffinityAnnotation)) return payload;

  const input = payload.input.flatMap((item): CanonicalOpenAIResponsesInputItem[] => {
    if (!hasResponsesItemAffinityAnnotation(item)) return [item];

    const itemSlots = (item as ResponsesItemWithAffinity)[OPAQUE_BLOB_AFFINITY];
    const contentAffinities = new Map<number, OpaqueBlobAffinity>();
    if (item.type === 'agent_message' && Array.isArray(item.content)) {
      for (const [contentIndex, content] of item.content.entries()) {
        if (content.type !== 'encrypted_content') continue;
        const affinity = content[OPAQUE_BLOB_AFFINITY]?.encrypted_content;
        if (affinity !== undefined) contentAffinities.set(contentIndex, affinity);
      }
    }

    const allAffinities: OpaqueBlobAffinity[] = [
      ...(itemSlots?.encrypted_content !== undefined ? [itemSlots.encrypted_content] : []),
      ...(itemSlots?.fingerprint !== undefined ? [itemSlots.fingerprint] : []),
      ...contentAffinities.values(),
    ];
    if (allAffinities.some(affinity => affinity.syntheticItem === true)) {
      return [];
    }

    const topLevelActions: Partial<Record<ResponsesTopLevelSlot, OpaqueBlobIngressAction>> = {};
    for (const slot of ['encrypted_content', 'fingerprint'] as const) {
      const affinity = itemSlots?.[slot];
      if (affinity === undefined) continue;
      const action = projectOpaqueBlobForTarget(affinity, target);
      if (isIncompatibleAffinityProjection(action) && affinityRequiresOriginalTarget(item, affinity)) {
        throw new Error(`Invariant broken: selected candidate does not satisfy required OpenAI Responses affinity slot "${slot}"`);
      }
      topLevelActions[slot] = action;
    }

    const topLevelActionValues = Object.values(topLevelActions);
    if (item.type === 'reasoning' && topLevelActionValues.some(isIncompatibleAffinityProjection)) {
      return [];
    }

    const { [OPAQUE_BLOB_AFFINITY]: _affinity, ...cleanItem } = item as ResponsesItemWithAffinity;
    const replacement = { ...cleanItem } as CanonicalOpenAIResponsesInputItem & Record<string, unknown>;
    for (const slot of ['encrypted_content', 'fingerprint'] as const) {
      const action = topLevelActions[slot];
      if (action === undefined) continue;
      if (action.kind === 'preserve') replacement[slot] = action.value;
      else delete replacement[slot];
    }

    if (contentAffinities.size > 0 && item.type === 'agent_message' && Array.isArray(item.content)) {
      const agentMessage = replacement as Extract<CanonicalOpenAIResponsesInputItem, { type: 'agent_message' }>;
      agentMessage.content = item.content.flatMap((content, contentIndex) => {
        const affinity = contentAffinities.get(contentIndex);
        if (affinity === undefined) return [content];
        const action = projectOpaqueBlobForTarget(affinity, target);
        if (action.kind === 'remove') return [];
        const { [OPAQUE_BLOB_AFFINITY]: _contentAffinity, ...cleanContent } = content as Extract<typeof content, { type: 'encrypted_content' }>;
        return [{ ...cleanContent, encrypted_content: action.value }];
      });
    }

    return [replacement];
  });

  return { ...payload, input };
};

// --- Egress sidecar stamping ---

const opaqueSlots = (item: OpenAIResponsesOutputItemEx): Array<{ key: string; value: string }> => {
  const slots: Array<{ key: string; value: string }> = [];
  if ('encrypted_content' in item && typeof item.encrypted_content === 'string' && !isOpenAIResponsesCompactShimItem(item)) {
    slots.push({ key: 'encrypted_content', value: item.encrypted_content });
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
  offset === 0 || event.sequence_number === undefined
    ? event
    : { ...event, sequence_number: event.sequence_number + offset };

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

export const wrapOpenAIResponsesAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  options: AffinityEgressOptions,
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      const reader = producer.open(source);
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
      ): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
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
        for await (const item of reader) {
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
        reader.discard();
      }
    })(), { moveResources: [source] });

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
