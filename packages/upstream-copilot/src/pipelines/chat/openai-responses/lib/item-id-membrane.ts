import { unwrapCopilotItemId, wrapCopilotItemId } from './item-id-carrier.ts';
import type { Result } from '@floway-dev/pipeline';
import {
  encodeHex,
  isJsonObject,
  type ProtocolDecodeError,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// Recognized OpenAI Responses output item prefixes and encrypted-state carrier
// fields. Unrecognized or future item types and event envelopes bypass
// rewriting and forward verbatim (open structural forwarding) so new upstream
// protocol additions never panic a live stream.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L57042-L59599
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L68023-L68281
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L68333-L68748
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L74970-L75020
const COPILOT_OUTPUT_ITEM_POLICIES = {
  message: { prefix: 'msg', carrier: null },
  reasoning: { prefix: 'rs', carrier: 'encrypted_content' },
  function_call: { prefix: 'fc', carrier: null },
  custom_tool_call: { prefix: 'ctc', carrier: null },
  web_search_call: { prefix: 'ws', carrier: null },
  tool_search_call: { prefix: 'tsc', carrier: null },
  tool_search_output: { prefix: 'tso', carrier: null },
  program: { prefix: 'cm', carrier: 'fingerprint' },
  program_output: { prefix: 'cmo', carrier: null },
  agent_message: { prefix: 'amsg', carrier: 'agent_content' },
  compaction: { prefix: 'cmp', carrier: 'encrypted_content' },
  shell_call: { prefix: 'sh', carrier: null },
  shell_call_output: { prefix: 'sho', carrier: null },
  apply_patch_call: { prefix: 'apc', carrier: null },
} as const;

type CopilotOutputItemType = keyof typeof COPILOT_OUTPUT_ITEM_POLICIES;
type CarrierItem = CanonicalOpenAIResponsesInputItem | OpenAIResponsesOutputItemEx;

const recognizeOutputItemType = (item: unknown): CopilotOutputItemType | null => {
  if (!isJsonObject(item) || typeof item.type !== 'string') return null;
  if (isOpenAIResponsesCompactionItem(item as { readonly type: string })) return 'compaction';
  if (Object.hasOwn(COPILOT_OUTPUT_ITEM_POLICIES, item.type)) return item.type as CopilotOutputItemType;
  return null;
};

const createPublicItemId = (type: CopilotOutputItemType): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const suffix = encodeHex(bytes);
  return `${COPILOT_OUTPUT_ITEM_POLICIES[type].prefix}_${suffix}`;
};

const mapCarrierValues = <TItem extends CarrierItem>(
  item: TItem,
  transform: (value: string) => string,
): TItem => {
  const type = recognizeOutputItemType(item);
  if (type === null) return item;
  const policy = COPILOT_OUTPUT_ITEM_POLICIES[type];
  switch (policy.carrier) {
  case 'encrypted_content': {
    const record = item as CarrierItem & { encrypted_content?: unknown };
    if (typeof record.encrypted_content !== 'string') return item;
    const next = transform(record.encrypted_content);
    return next === record.encrypted_content ? item : { ...item, encrypted_content: next } as TItem;
  }
  case 'fingerprint': {
    const record = item as CarrierItem & { fingerprint?: unknown };
    if (typeof record.fingerprint !== 'string') return item;
    const next = transform(record.fingerprint);
    return next === record.fingerprint ? item : { ...item, fingerprint: next } as TItem;
  }
  case 'agent_content': {
    const record = item as Extract<CarrierItem, { type: 'agent_message' }>;
    if (!Array.isArray(record.content)) return item;
    let changed = false;
    const content = record.content.map(part => {
      if (!isJsonObject(part) || part.type !== 'encrypted_content' || typeof part.encrypted_content !== 'string') {
        return part;
      }
      const next = transform(part.encrypted_content);
      if (next === part.encrypted_content) return part;
      changed = true;
      return { ...part, encrypted_content: next };
    });
    return changed ? { ...item, content } as TItem : item;
  }
  case null:
    return item;
  }
};

const restoreInputItem = (
  item: CanonicalOpenAIResponsesInputItem,
): Result<CanonicalOpenAIResponsesInputItem, string> => {
  if (!isJsonObject(item)) return { ok: true, value: item };

  const upstreamItemIds = new Set<string>();
  const restored = mapCarrierValues(item, value => {
    const decoded = unwrapCopilotItemId(value);
    if (decoded.kind === 'foreign') return value;
    upstreamItemIds.add(decoded.id);
    return decoded.value;
  });

  if (upstreamItemIds.size === 0) return { ok: true, value: restored };
  if (upstreamItemIds.size > 1) {
    return { ok: false, error: 'Copilot OpenAI Responses item carries conflicting upstream ids' };
  }
  return { ok: true, value: { ...restored, id: [...upstreamItemIds][0] } as CanonicalOpenAIResponsesInputItem };
};

export const restoreInputItemIds = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): Result<CanonicalOpenAIResponsesInputItem[], string> => {
  let changed = false;
  const restored: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of input) {
    const next = restoreInputItem(item);
    if (!next.ok) return next;
    if (next.value !== item) changed = true;
    restored.push(next.value);
  }
  return { ok: true, value: changed ? restored : (input as CanonicalOpenAIResponsesInputItem[]) };
};

const carrierValueCount = (item: OpenAIResponsesOutputItemEx): number => {
  let count = 0;
  mapCarrierValues(item, value => {
    count += 1;
    return value;
  });
  return count;
};

const normalizeRecognizedItem = (
  item: OpenAIResponsesOutputItemEx,
  publicId: string,
): OpenAIResponsesOutputItemEx => {
  if (carrierValueCount(item) === 0) {
    return { ...item, id: publicId } as OpenAIResponsesOutputItemEx;
  }

  const upstreamId = 'id' in item ? item.id : undefined;
  if (typeof upstreamId !== 'string' || upstreamId.length === 0) {
    return { ...item, id: publicId } as OpenAIResponsesOutputItemEx;
  }

  return {
    ...mapCarrierValues(item, value => wrapCopilotItemId(value, upstreamId)),
    id: publicId,
  } as OpenAIResponsesOutputItemEx;
};

interface TrackedItem {
  readonly type: CopilotOutputItemType;
  readonly publicId: string;
}

export interface StreamItemIdNormalizer {
  readonly normalize: (event: OpenAIResponsesStreamEventEx) => OpenAIResponsesStreamEventEx;
  readonly normalizeError: <TransportError>(
    error: ProtocolStreamError<TransportError>,
  ) => ProtocolStreamError<TransportError>;
}

const isProtocolDecodeError = <TransportError>(
  error: ProtocolStreamError<TransportError>,
): error is ProtocolDecodeError =>
  typeof error === 'object' && error !== null && 'kind' in error && error.kind === 'protocol';

const trackObservedItem = (
  items: Map<number, TrackedItem>,
  outputIndex: number,
  item: unknown,
): TrackedItem | null => {
  const type = recognizeOutputItemType(item);
  if (type === null) {
    items.delete(outputIndex);
    return null;
  }
  const existing = items.get(outputIndex);
  if (existing?.type === type) return existing;
  const tracked: TrackedItem = { type, publicId: createPublicItemId(type) };
  items.set(outputIndex, tracked);
  return tracked;
};

const normalizeResponseOutput = <TResponse extends { readonly output?: unknown }>(
  response: TResponse,
  items: Map<number, TrackedItem>,
): TResponse => {
  if (!Array.isArray(response.output) || response.output.length === 0) return response;
  let changed = false;
  const output = response.output.map((item: unknown, outputIndex: number) => {
    if (!isJsonObject(item) || typeof item.type !== 'string') return item;
    const typedItem = item as unknown as OpenAIResponsesOutputItemEx;
    const tracked = trackObservedItem(items, outputIndex, typedItem);
    if (tracked === null) return item;
    changed = true;
    return normalizeRecognizedItem(typedItem, tracked.publicId);
  });
  return changed ? { ...response, output } : response;
};

export const createStreamItemIdNormalizer = (): StreamItemIdNormalizer => {
  const items = new Map<number, TrackedItem>();

  const normalize = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx => {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      if (!isJsonObject(event.item)) return event;
      const tracked = trackObservedItem(items, event.output_index, event.item);
      if (tracked === null) return event;
      return { ...event, item: normalizeRecognizedItem(event.item, tracked.publicId) };
    }

    if (
      event.type === 'response.queued'
      || event.type === 'response.created'
      || event.type === 'response.in_progress'
      || event.type === 'response.completed'
      || event.type === 'response.incomplete'
      || event.type === 'response.failed'
    ) {
      if (!isJsonObject(event.response)) return event;
      const normalized = normalizeResponseOutput(event.response, items);
      return normalized === event.response ? event : { ...event, response: normalized };
    }

    const carrier = event as OpenAIResponsesStreamEventEx & { item_id?: unknown; output_index?: unknown };
    if (typeof carrier.item_id === 'string' && typeof carrier.output_index === 'number') {
      const tracked = items.get(carrier.output_index);
      if (tracked !== undefined) {
        return { ...carrier, item_id: tracked.publicId } as OpenAIResponsesStreamEventEx;
      }
    }

    return event;
  };

  const normalizeError = <TransportError>(
    error: ProtocolStreamError<TransportError>,
  ): ProtocolStreamError<TransportError> => {
    if (!isProtocolDecodeError(error) || !isJsonObject(error.event) || !isJsonObject(error.event.failed)) {
      return error;
    }
    const failed = error.event.failed;
    if (failed.type !== 'response.failed' || !isJsonObject(failed.response)) return error;
    const normalized = normalizeResponseOutput(failed.response, items);
    if (normalized === failed.response) return error;
    return {
      ...error,
      event: {
        ...error.event,
        failed: {
          ...failed,
          response: normalized,
        },
      },
    };
  };

  return { normalize, normalizeError };
};

export const normalizeCompactionResult = (
  response: OpenAIResponsesCompactionResultEx,
): OpenAIResponsesCompactionResultEx => {
  if (!Array.isArray(response.output)) return response;
  return {
    ...response,
    output: response.output.map(item => {
      if (!isJsonObject(item) || !isOpenAIResponsesCompactionItem(item)) return item;
      return normalizeRecognizedItem(item, createPublicItemId('compaction'));
    }),
  };
};
