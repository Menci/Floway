import {
  analyzeOptionalAffinity,
  hasOpaqueBlobAffinity,
  isIncompatibleAffinityProjection,
  projectOpaqueBlobForTarget,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  toOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type OptionalAffinity,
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
}

export const OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS: readonly OpenAIChatCompletionsArrayAffinityCarrier[] = [
  {
    field: 'reasoning_details',
    entryType: 'reasoning.encrypted',
    domain: 'openai-chat-completions.reasoning_details.reasoning.encrypted.data',
  },
  {
    field: 'thinking_blocks',
    entryType: 'redacted_thinking',
    domain: 'openai-chat-completions.thinking_blocks.redacted_thinking.data',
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

const hasReasoning = (message: OpenAIChatCompletionsAssistantMessageEx<TextValue>): boolean =>
  REASONING_FIELDS.some(field => {
    const value = message[field];
    return isTextValue(value)
      ? isTextValueNonEmpty(value)
      : value != null && (!Array.isArray(value) || value.length > 0);
  });

export const unwrapOpenAIChatCompletionsAffinity = async <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<OpenAIChatCompletionsPayloadEx<TText>>> => {
  let messages: OpenAIChatCompletionsMessageEx<TText>[] | undefined;
  const entries: OptionalAffinity[] = [];
  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    let next: OpenAIChatCompletionsAssistantMessageEx<TText> | undefined;
    if (typeof message.reasoning_opaque === 'string') {
      const blob = await codec.unwrap(message.reasoning_opaque, 'openai-chat-completions.reasoning_opaque');
      if (blob.kind === 'owned') {
        entries.push({ blob, carriesReasoning: hasReasoning(message) });
        next = withOpaqueBlobAffinity(message, { reasoning_opaque: toOpaqueBlobAffinity(blob) });
      }
    }
    for (const { field, entryType, domain } of OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS) {
      const values = message[field];
      if (!Array.isArray(values)) continue;
      let annotated: unknown[] | undefined;
      for (const [i, entry] of values.entries()) {
        if (!isArrayAffinityCarrierEntry(entry, entryType)) continue;
        const blob = await codec.unwrap(entry.data, domain);
        if (blob.kind === 'foreign') continue;
        entries.push({ blob, carriesReasoning: true });
        annotated ??= values.slice();
        annotated[i] = withOpaqueBlobAffinity(entry, { data: toOpaqueBlobAffinity(blob) });
      }
      if (annotated) {
        next ??= { ...message };
        next[field] = annotated;
      }
    }
    if (next) {
      messages ??= payload.messages.slice();
      messages[index] = next;
    }
  }
  return { payload: messages ? { ...payload, messages } : payload, analysis: analyzeOptionalAffinity(entries) };
};

export const projectOpenAIChatCompletionsAffinityIngress = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  target: OpaqueBlobCompatibilityIdentity,
): OpenAIChatCompletionsPayloadEx<TText> => {
  let messages: OpenAIChatCompletionsMessageEx<TText>[] | undefined;
  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    let next = hasOpaqueBlobAffinity(message) ? stripOpaqueBlobAffinity(message) : undefined;
    let incompatible = false;
    const opaque = readOpaqueBlobAffinitySlots(message)?.reasoning_opaque;
    if (next && opaque) {
      const action = projectOpaqueBlobForTarget(opaque, target);
      if (action.kind === 'preserve') next.reasoning_opaque = action.value;
      else {
        incompatible = action.incompatible;
        delete next.reasoning_opaque;
      }
    }
    for (const { field, entryType } of OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS) {
      if (incompatible) break;
      const values = message[field];
      if (!Array.isArray(values)) continue;
      let rewritten: unknown[] | undefined;
      for (const [i, entry] of values.entries()) {
        const affinity = isArrayAffinityCarrierEntry(entry, entryType) && readOpaqueBlobAffinitySlots(entry)?.data;
        if (!affinity) {
          rewritten?.push(entry);
          continue;
        }
        rewritten ??= values.slice(0, i);
        const action = projectOpaqueBlobForTarget(affinity, target);
        if (isIncompatibleAffinityProjection(action)) {
          incompatible = true;
          break;
        }
        if (action.kind === 'preserve') rewritten.push({ ...stripOpaqueBlobAffinity(entry), data: action.value });
      }
      if (rewritten) {
        next ??= { ...message };
        if (rewritten.length) next[field] = rewritten;
        else delete next[field];
      }
    }
    if (!next) continue;
    if (incompatible) {
      delete next.reasoning_opaque;
      for (const field of REASONING_FIELDS) delete next[field];
    }
    messages ??= payload.messages.slice();
    messages[index] = next;
  }
  return messages ? { ...payload, messages } : payload;
};
