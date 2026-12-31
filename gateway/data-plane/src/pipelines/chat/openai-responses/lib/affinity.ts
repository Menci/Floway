import {
  affinityIdentityOf,
  analyzeAffinity,
  hasOpaqueBlobAffinity,
  projectOpaqueBlobForTarget,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  toOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityEgressOptions,
  type AffinityUnwrapResult,
  type AffinityIdentity,
  type OptionalAffinity,
  type OpaqueBlobAffinity,
} from '../../common/index.ts';
import { isOpenAIResponsesCompactShimItem } from './compact.ts';
import { readSafeJsonInteger, requireNonNegativeSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  ok,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  type OpenAIResponsesAgentMessageContent,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesOutputReasoning,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { OperationStreamError } from '@floway-dev/upstream';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

type InputItem = CanonicalOpenAIResponsesInputItem<TextValue>;
type ResponsesTopLevelSlot = 'encrypted_content' | 'fingerprint';
type Carrier = { key: ResponsesTopLevelSlot; value: string } | { key: string; value: string; contentIndex: number };

const carrierDomain = (itemType: string, slot: string): string =>
  `openai-responses.${isOpenAIResponsesCompactionItem({ type: itemType }) ? 'compaction' : itemType}.${slot}`;

const itemInheritsRequiredTarget = (item: InputItem): boolean =>
  item.type === 'program' || item.type === 'program_output'
  || (isOpenAIResponsesCompactionItem(item) && !isOpenAIResponsesCompactShimItem(item));

const requiresOriginalTarget = (item: InputItem, affinity: OpaqueBlobAffinity): boolean =>
  isOpenAIResponsesCompactionItem(item) ? affinity.originalValue !== undefined : itemInheritsRequiredTarget(item);

const opaqueSlots = (item: InputItem | OpenAIResponsesOutputItemEx): Carrier[] => {
  const slots: Carrier[] = [];
  if ('encrypted_content' in item && typeof item.encrypted_content === 'string' && !isOpenAIResponsesCompactShimItem(item)) {
    slots.push({ key: 'encrypted_content', value: item.encrypted_content });
  }
  if (item.type === 'program' && typeof item.fingerprint === 'string') {
    slots.push({ key: 'fingerprint', value: item.fingerprint });
  }
  if (item.type === 'agent_message' && Array.isArray(item.content)) {
    for (const [contentIndex, part] of item.content.entries()) {
      if (part.type === 'encrypted_content' && typeof part.encrypted_content === 'string') {
        slots.push({ key: `content.${contentIndex}.encrypted_content`, value: part.encrypted_content, contentIndex });
      }
    }
  }
  return slots;
};

export const unwrapOpenAIResponsesAffinity = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload<TextValue>, 'input'>,
>(
  payload: TPayload,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<TPayload>> => {
  const required: AffinityIdentity[] = [];
  const preferred: AffinityIdentity[] = [];
  const optional: OptionalAffinity[] = [];
  let latest: AffinityIdentity | undefined;
  let input: InputItem[] | undefined;
  for (const [index, item] of payload.input.entries()) {
    const slots = opaqueSlots(item);
    // Even a foreign carrier prevents this item from inheriting the preceding target.
    if (slots.length === 0) {
      if (latest && itemInheritsRequiredTarget(item)) {
        required.push(latest);
        preferred.push(latest);
      }
      continue;
    }
    const top: Partial<Record<ResponsesTopLevelSlot, OpaqueBlobAffinity>> = {};
    let content: OpenAIResponsesAgentMessageContent<TextValue>[] | undefined;
    const before = { preferred: preferred.length, optional: optional.length };
    let synthetic = false;
    for (const slot of slots) {
      const blob = await codec.unwrap(slot.value, carrierDomain(item.type, slot.key));
      if (blob.kind === 'foreign') continue;
      latest = affinityIdentityOf(blob);
      const affinity = toOpaqueBlobAffinity(blob);
      if (requiresOriginalTarget(item, affinity)) {
        required.push(latest);
        preferred.push(latest);
      } else {
        optional.push({ blob, loss: item.type === 'reasoning' ? 'item' : 'value' });
      }
      synthetic ||= affinity.syntheticItem === true;
      if ('contentIndex' in slot) {
        if (item.type !== 'agent_message') throw new Error('Nested affinity requires an agent message');
        content ??= item.content.slice();
        content[slot.contentIndex] = withOpaqueBlobAffinity(content[slot.contentIndex]!, { encrypted_content: affinity });
      } else {
        top[slot.key] = affinity;
      }
    }
    // A synthetic item contributes routing requirements but never reaches the
    // upstream, so dropping it cannot cost content or affect replay preference.
    if (synthetic) {
      preferred.length = before.preferred;
      optional.length = before.optional;
    }
    const annotated = content && item.type === 'agent_message' ? { ...item, content } : item;
    const next = top.encrypted_content || top.fingerprint ? withOpaqueBlobAffinity(annotated, top) : annotated;
    if (next === item) continue;
    input ??= payload.input.slice();
    input[index] = next;
  }
  return {
    payload: input ? { ...payload, input } : payload,
    analysis: analyzeAffinity(optional, required, preferred),
  };
};

export const projectOpenAIResponsesAffinityIngress = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload<TextValue>, 'input'>,
>(
  payload: TPayload,
  target: OpaqueBlobCompatibilityIdentity,
): TPayload => {
  let input: InputItem[] | undefined;
  for (const [index, item] of payload.input.entries()) {
    const slots = readOpaqueBlobAffinitySlots(item);
    const nested = item.type === 'agent_message' && Array.isArray(item.content) && item.content.some(hasOpaqueBlobAffinity);
    if (!slots && !nested) {
      input?.push(item);
      continue;
    }
    input ??= payload.input.slice(0, index);
    if (slots?.encrypted_content?.syntheticItem || slots?.fingerprint?.syntheticItem) continue;
    let next = stripOpaqueBlobAffinity(item);
    if (nested && next.type === 'agent_message') {
      const content: OpenAIResponsesAgentMessageContent<TextValue>[] = [];
      let synthetic = false;
      for (const part of next.content) {
        const affinity = part.type === 'encrypted_content' && readOpaqueBlobAffinitySlots(part)?.encrypted_content;
        if (!affinity) {
          content.push(part);
          continue;
        }
        if (affinity.syntheticItem) {
          synthetic = true;
          break;
        }
        const action = projectOpaqueBlobForTarget(affinity, target);
        if (action.kind === 'preserve') content.push({ ...stripOpaqueBlobAffinity(part), encrypted_content: action.value });
      }
      if (synthetic) continue;
      next = { ...next, content };
    }
    let drop = false;
    for (const slot of ['encrypted_content', 'fingerprint'] as const) {
      const affinity = slots?.[slot];
      if (!affinity) continue;
      const action = projectOpaqueBlobForTarget(affinity, target);
      if (action.kind === 'preserve') {
        next = { ...next, [slot]: action.value };
        continue;
      }
      if (action.incompatible && requiresOriginalTarget(item, affinity)) {
        throw new Error(`Invariant broken: selected candidate does not satisfy required OpenAI Responses affinity slot "${slot}"`);
      }
      if (action.incompatible && item.type === 'reasoning') drop = true;
      Reflect.deleteProperty(next, slot);
    }
    if (!drop) input.push(next);
  }
  return input ? { ...payload, input } : payload;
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

const addSequenceOffset = <T extends OpenAIResponsesStreamEventEx>(event: T, offset: number): T => {
  if (offset === 0 || event.sequence_number === undefined) return event;
  const seq = readSafeJsonInteger(event.sequence_number);
  return seq === undefined ? event : { ...event, sequence_number: seq + offset };
};

interface SyntheticPrefix {
  readonly originalOutputIndex: number;
  readonly item: OpenAIResponsesOutputReasoning;
}

const createItemWrapper = (options: AffinityEgressOptions) => {
  const wrapped = new Map<string, Promise<string>>();
  const wrap = (type: string, index: number, slot: string, value?: string) => {
    const key = value === undefined ? `${index}\0${slot}` : `${index}\0${slot}\0${value}`;
    let result = wrapped.get(key);
    if (!result) {
      result = options.codec.wrap(value, options.affinity, carrierDomain(type, slot));
      wrapped.set(key, result);
    }
    return result;
  };

  const wrapItem = async (item: OpenAIResponsesOutputItemEx, index: number): Promise<OpenAIResponsesOutputItemEx> => {
    const slots = opaqueSlots(item);
    if (!slots.length) return item;
    const replacements = new Map<string, string>();
    await Promise.all(slots.map(async ({ key, value }) => {
      replacements.set(key, await wrap(item.type, index, key, value));
    }));
    return replaceOpaqueSlots(item, replacements);
  };

  const ensureCarrier = async (item: OpenAIResponsesOutputItemEx, index: number): Promise<OpenAIResponsesOutputItemEx> => {
    if (opaqueSlots(item).length) return item;
    if (!canCarryAffinity(item)) throw new Error(`OpenAI Responses item type ${item.type} cannot carry affinity`);
    if (item.type === 'program') {
      return { ...item, fingerprint: await wrap(item.type, index, 'fingerprint') };
    }
    if (item.type === 'agent_message' && Array.isArray(item.content)) {
      const encrypted = await wrap(item.type, index, `content.${item.content.length}.encrypted_content`);
      return { ...item, content: [...item.content, { type: 'encrypted_content', encrypted_content: encrypted }] };
    }
    return { ...item, encrypted_content: await wrap(item.type, index, 'encrypted_content') } as OpenAIResponsesOutputItemEx;
  };
  return { wrapItem, ensureCarrier };
};

export const wrapOpenAIResponsesAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  options: AffinityEgressOptions,
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      const reader = producer.open(source);
      const { wrapItem, ensureCarrier } = createItemWrapper(options);
      let firstItem: { readonly outputIndex: number; readonly canCarry: boolean } | undefined;
      let prefix: SyntheticPrefix | undefined;

      // The only inserted item always emits exactly one added/done pair.
      const shifted = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
        if (!prefix) return event;
        if ('output_index' in event) {
          const index = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
          const output_index = index < prefix.originalOutputIndex ? index : index + 1;
          return addSequenceOffset({ ...event, output_index }, 2);
        }
        return addSequenceOffset(event, 2);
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

        yield ok({
          type: 'response.output_item.added',
          output_index: prefix.originalOutputIndex,
          item: added,
          ...(sequenceNumber !== undefined ? { sequence_number: sequenceNumber } : {}),
        });

        yield ok({
          type: 'response.output_item.done',
          output_index: prefix.originalOutputIndex,
          item,
          ...(sequenceNumber !== undefined ? { sequence_number: sequenceNumber + 1 } : {}),
        });
      };

      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
            const outputIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
            let outputItem = await wrapItem(event.item, outputIndex);
            if (!firstItem) {
              firstItem = { outputIndex, canCarry: canCarryAffinity(outputItem) };
              if (!firstItem.canCarry) yield* insertPrefix(outputIndex, readSafeJsonInteger(event.sequence_number));
            }
            if (event.type === 'response.output_item.done' && firstItem.canCarry && outputIndex === firstItem.outputIndex) {
              outputItem = await ensureCarrier(outputItem, outputIndex);
            }
            yield ok(shifted({ ...event, item: outputItem }));
            continue;
          }

          const terminal = event.type === 'response.completed' || event.type === 'response.incomplete';
          const active = event.type === 'response.created' || event.type === 'response.in_progress';
          if (terminal || active || event.type === 'response.queued' || event.type === 'response.failed') {
            const output = await Promise.all(event.response.output.map(wrapItem));
            if (!firstItem && (active || terminal)) {
              const first = output[0];
              if (first) firstItem = { outputIndex: 0, canCarry: canCarryAffinity(first) };
              if ((first || terminal) && !firstItem?.canCarry) yield* insertPrefix(0, readSafeJsonInteger(event.sequence_number));
            }
            if (terminal && firstItem?.canCarry) {
              const index = firstItem.outputIndex;
              if (output[index]) output[index] = await ensureCarrier(output[index], index);
            }
            if (prefix) output.splice(prefix.originalOutputIndex, 0, prefix.item);
            yield ok(addSequenceOffset({ ...event, response: { ...event.response, output } }, prefix ? 2 : 0));
            continue;
          }
          yield ok(shifted(event));
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [source] });
