import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  hasOpaqueBlobAffinity,
  isIncompatibleAffinityProjection,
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
import { isTextValue, isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsEncryptedReasoningDetail,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsRedactedThinkingBlock,
} from '@floway-dev/protocols/openai-chat-completions';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

export type OpenAIChatCompletionsArrayAffinityCarrierEntry =
  | OpenAIChatCompletionsEncryptedReasoningDetail
  | OpenAIChatCompletionsRedactedThinkingBlock;

export interface OpenAIChatCompletionsArrayAffinityCarrier {
  readonly field: 'reasoning_details' | 'thinking_blocks';
  readonly entryType: OpenAIChatCompletionsArrayAffinityCarrierEntry['type'];
  readonly domain: string;
  readonly label: string;
}

export const OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS: readonly OpenAIChatCompletionsArrayAffinityCarrier[] = [
  {
    field: 'reasoning_details',
    entryType: 'reasoning.encrypted',
    domain: 'openai-chat-completions.reasoning_details.reasoning.encrypted.data',
    label: 'encrypted reasoning detail',
  },
  {
    field: 'thinking_blocks',
    entryType: 'redacted_thinking',
    domain: 'openai-chat-completions.thinking_blocks.redacted_thinking.data',
    label: 'redacted thinking block',
  },
];

export const isArrayAffinityCarrierEntry = (
  value: unknown,
  entryType: OpenAIChatCompletionsArrayAffinityCarrier['entryType'],
): value is OpenAIChatCompletionsArrayAffinityCarrierEntry => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'type' in value && value.type === entryType && 'data' in value && typeof value.data === 'string';
};

const REASONING_FIELDS = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'reasoning_items',
  'thinking_blocks',
] as const;

const hasAssistantAffinityAnnotation = (message: OpenAIChatCompletionsMessageEx<TextValue>): boolean => {
  if (message.role !== 'assistant') return false;
  if (hasOpaqueBlobAffinity(message)) return true;
  return OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS.some(({ field, entryType }) => {
    const entries = message[field];
    return Array.isArray(entries) && entries.some(entry =>
      isArrayAffinityCarrierEntry(entry, entryType) && hasOpaqueBlobAffinity(entry));
  });
};

export const unwrapOpenAIChatCompletionsAffinity = async <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<OpenAIChatCompletionsPayloadEx<TText>>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly arrays: Map<OpenAIChatCompletionsArrayAffinityCarrier, Map<number, DecodedAffinityBlob>>;
  }> = [];
  let hasOwned = false;

  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    const opaque = typeof message.reasoning_opaque === 'string'
      ? await codec.unwrap(message.reasoning_opaque, 'openai-chat-completions.reasoning_opaque')
      : undefined;
    if (opaque?.kind === 'owned') hasOwned = true;
    const arrays = new Map<OpenAIChatCompletionsArrayAffinityCarrier, Map<number, DecodedAffinityBlob>>();
    for (const carrier of OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS) {
      const entries = message[carrier.field];
      if (!Array.isArray(entries)) continue;
      const decodedEntries = new Map<number, DecodedAffinityBlob>();
      for (const [entryIndex, entry] of entries.entries()) {
        if (!isArrayAffinityCarrierEntry(entry, carrier.entryType)) continue;
        const decoded = await codec.unwrap(entry.data, carrier.domain);
        if (decoded.kind === 'owned') hasOwned = true;
        decodedEntries.set(entryIndex, decoded);
      }
      if (decodedEntries.size > 0) arrays.set(carrier, decodedEntries);
    }
    if (opaque !== undefined || arrays.size > 0) locations.push({ index, opaque, arrays });
  }

  if (!hasOwned) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const locationsByMessage = new Map(locations.map(location => [location.index, location]));
  const annotatedMessages = payload.messages.map((message, index): OpenAIChatCompletionsMessageEx<TText> => {
    const location = locationsByMessage.get(index);
    if (location === undefined || message.role !== 'assistant') return message;
    const ownedOpaque = location.opaque?.kind === 'owned' ? location.opaque : undefined;
    const hasOwnedArrays = [...location.arrays.values()].some(entries =>
      [...entries.values()].some(blob => blob.kind === 'owned'));
    if (ownedOpaque === undefined && !hasOwnedArrays) return message;

    const next: OpenAIChatCompletionsAssistantMessageEx<TText> = ownedOpaque !== undefined
      ? withOpaqueBlobAffinity(message, { reasoning_opaque: toOpaqueBlobAffinity(ownedOpaque) })
      : { ...message };
    for (const [carrier, decodedEntries] of location.arrays) {
      const entries = message[carrier.field];
      if (!Array.isArray(entries) || ![...decodedEntries.values()].some(blob => blob.kind === 'owned')) continue;
      next[carrier.field] = entries.map((entry, entryIndex) => {
        const decoded = decodedEntries.get(entryIndex);
        if (decoded?.kind !== 'owned' || !isArrayAffinityCarrierEntry(entry, carrier.entryType)) {
          return entry;
        }
        return withOpaqueBlobAffinity(entry, { data: toOpaqueBlobAffinity(decoded) });
      });
    }
    return next;
  });

  const analysis = defineAffinityAnalysis([], candidate => {
    const messages = locations.map(({ index, opaque, arrays }) => {
      const projections = [...arrays.values()].flatMap(entries =>
        [...entries.values()].map(blob => projectOptionalAffinityBlob(blob, candidate)));
      if (opaque !== undefined) projections.push(projectOptionalAffinityBlob(opaque, candidate));
      const dropsReasoning = projections.some(isIncompatibleAffinityProjection);
      const message = payload.messages[index];
      const hasReasoning = message?.role === 'assistant' && REASONING_FIELDS.some(field => {
        const value = message[field];
        return isTextValue(value)
          ? isTextValueNonEmpty(value)
          : value != null && (!Array.isArray(value) || value.length > 0);
      });
      return {
        degrades: (dropsReasoning && hasReasoning)
          || projections.some(projection => projection.kind === 'remove' && projection.degrades),
        preferred: projections.every(projection => projection.preferred),
      };
    });

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.degrades),
      preferred: messages.every(message => message.preferred),
    };
  });

  return {
    payload: { ...payload, messages: annotatedMessages },
    analysis,
  };
};

export const projectOpenAIChatCompletionsAffinityIngress = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  target: OpaqueBlobCompatibilityIdentity,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (!payload.messages.some(hasAssistantAffinityAnnotation)) return payload;

  const nextMessages = payload.messages.map((message): OpenAIChatCompletionsMessageEx<TText> => {
    if (message.role !== 'assistant' || !hasAssistantAffinityAnnotation(message)) return message;
    const opaqueAffinity = readOpaqueBlobAffinitySlots(message)?.reasoning_opaque;
    const opaqueAction = opaqueAffinity === undefined
      ? undefined
      : projectOpaqueBlobForTarget(opaqueAffinity, target);

    const arrayActions = new Map<OpenAIChatCompletionsArrayAffinityCarrier, Map<number, OpaqueBlobIngressAction>>();
    for (const carrier of OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS) {
      const entries = message[carrier.field];
      if (!Array.isArray(entries)) continue;
      const entryActions = new Map<number, OpaqueBlobIngressAction>();
      for (const [entryIndex, entry] of entries.entries()) {
        if (!isArrayAffinityCarrierEntry(entry, carrier.entryType)) continue;
        const entryAffinity = readOpaqueBlobAffinitySlots(entry)?.data;
        if (entryAffinity !== undefined) {
          entryActions.set(entryIndex, projectOpaqueBlobForTarget(entryAffinity, target));
        }
      }
      if (entryActions.size > 0) arrayActions.set(carrier, entryActions);
    }

    const actions: OpaqueBlobIngressAction[] = [...arrayActions.values()].flatMap(entries => [...entries.values()]);
    if (opaqueAction !== undefined) actions.push(opaqueAction);
    const cleanAssistant = stripOpaqueBlobAffinity(message);

    if (actions.some(isIncompatibleAffinityProjection)) {
      const cleaned: OpenAIChatCompletionsAssistantMessageEx<TText> = { ...cleanAssistant };
      delete cleaned.reasoning_opaque;
      for (const field of REASONING_FIELDS) delete cleaned[field];
      return cleaned;
    }

    const next: OpenAIChatCompletionsAssistantMessageEx<TText> = { ...cleanAssistant };
    if (opaqueAction?.kind === 'preserve') {
      next.reasoning_opaque = opaqueAction.value;
    } else if (opaqueAction?.kind === 'remove') {
      delete next.reasoning_opaque;
    }

    for (const [carrier, entryActions] of arrayActions) {
      const entries = message[carrier.field];
      if (!Array.isArray(entries)) continue;
      const rewritten = entries.flatMap((entry, entryIndex) => {
        const action = entryActions.get(entryIndex);
        if (action === undefined) return [entry];
        if (!isArrayAffinityCarrierEntry(entry, carrier.entryType)) {
          throw new Error(`Recorded ${carrier.label} is missing at index ${entryIndex}`);
        }
        const cleanEntry = stripOpaqueBlobAffinity(entry);
        if (action.kind === 'remove') return [];
        return [{ ...cleanEntry, data: action.value }];
      });
      if (rewritten.length === 0) {
        delete next[carrier.field];
      } else {
        next[carrier.field] = rewritten;
      }
    }

    return next;
  });

  return { ...payload, messages: nextMessages };
};
