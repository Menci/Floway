import { unwrapCopilotItemId, wrapCopilotItemId } from './responses-item-id-carrier.ts';
import { encodeHex } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// OpenAI's published examples establish these item-specific prefixes. Keeping
// the Copilot output inventory closed prevents a new upstream item kind from
// leaking its raw id before we have verified its replay behavior.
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

const isCopilotOutputItemType = (type: string): type is CopilotOutputItemType =>
  Object.hasOwn(COPILOT_OUTPUT_ITEM_POLICIES, type);

const copilotOutputItemType = (item: OpenAIResponsesOutputItemEx): CopilotOutputItemType => {
  if (isOpenAIResponsesCompactionItem(item)) return 'compaction';
  if (isCopilotOutputItemType(item.type)) return item.type;
  throw new TypeError(`Unsupported Copilot OpenAI Responses output item type '${item.type}'`);
};

const createPublicItemId = (type: CopilotOutputItemType): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const suffix = encodeHex(bytes);
  return `${COPILOT_OUTPUT_ITEM_POLICIES[type].prefix}_${suffix}`;
};

const unwrapSingleCarrier = (value: string, upstreamItemIds: Set<string>): string => {
  const decoded = unwrapCopilotItemId(value);
  if (decoded.kind === 'foreign') return value;
  upstreamItemIds.add(decoded.id);
  return decoded.value;
};

const singleUpstreamId = (upstreamItemIds: Set<string>): string | null => {
  if (upstreamItemIds.size === 0) return null;
  if (upstreamItemIds.size > 1) {
    throw new TypeError('Copilot OpenAI Responses item carries conflicting upstream ids');
  }
  return [...upstreamItemIds][0]!;
};

export const restoreInputItem = (item: CanonicalOpenAIResponsesInputItem): CanonicalOpenAIResponsesInputItem => {
  const upstreamItemIds = new Set<string>();
  if (item.type === 'reasoning') {
    if (typeof item.encrypted_content !== 'string') return item;
    const encryptedContent = unwrapSingleCarrier(item.encrypted_content, upstreamItemIds);
    const id = singleUpstreamId(upstreamItemIds);
    return id === null ? item : { ...item, encrypted_content: encryptedContent, id };
  }
  if (isOpenAIResponsesCompactionItem(item)) {
    if (typeof item.encrypted_content !== 'string') return item;
    const encryptedContent = unwrapSingleCarrier(item.encrypted_content, upstreamItemIds);
    const id = singleUpstreamId(upstreamItemIds);
    return id === null ? item : { ...item, encrypted_content: encryptedContent, id };
  }
  if (item.type === 'program') {
    const fingerprint = unwrapSingleCarrier(item.fingerprint, upstreamItemIds);
    const id = singleUpstreamId(upstreamItemIds);
    return id === null ? item : { ...item, fingerprint, id };
  }
  if (item.type === 'agent_message') {
    const content = item.content.map(part =>
      part.type === 'encrypted_content' && typeof part.encrypted_content === 'string'
        ? { ...part, encrypted_content: unwrapSingleCarrier(part.encrypted_content, upstreamItemIds) }
        : part);
    const id = singleUpstreamId(upstreamItemIds);
    return id === null ? item : { ...item, content, id };
  }
  return item;
};

const requireUpstreamId = (item: OpenAIResponsesOutputItemEx): string => {
  const upstreamId = 'id' in item ? item.id : undefined;
  if (typeof upstreamId !== 'string' || upstreamId.length === 0) {
    throw new TypeError(`Copilot OpenAI Responses ${item.type} item has replay state but no upstream id`);
  }
  return upstreamId;
};

const normalizeObservedItem = (item: OpenAIResponsesOutputItemEx, publicId: string): OpenAIResponsesOutputItemEx => {
  if (isOpenAIResponsesCompactionItem(item)) {
    if (typeof item.encrypted_content !== 'string') return { ...item, id: publicId };
    const upstreamId = requireUpstreamId(item);
    return { ...item, encrypted_content: wrapCopilotItemId(item.encrypted_content, upstreamId), id: publicId };
  }
  switch (item.type) {
  case 'reasoning': {
    if (typeof item.encrypted_content !== 'string') return { ...item, id: publicId };
    const upstreamId = requireUpstreamId(item);
    return { ...item, encrypted_content: wrapCopilotItemId(item.encrypted_content, upstreamId), id: publicId };
  }
  case 'program': {
    const upstreamId = requireUpstreamId(item);
    return { ...item, fingerprint: wrapCopilotItemId(item.fingerprint, upstreamId), id: publicId };
  }
  case 'agent_message': {
    const hasCarrier = item.content.some(part => part.type === 'encrypted_content' && typeof part.encrypted_content === 'string');
    if (!hasCarrier) return { ...item, id: publicId };
    const upstreamId = requireUpstreamId(item);
    return {
      ...item,
      content: item.content.map(part =>
        part.type === 'encrypted_content' && typeof part.encrypted_content === 'string'
          ? { ...part, encrypted_content: wrapCopilotItemId(part.encrypted_content, upstreamId) }
          : part),
      id: publicId,
    };
  }
  case 'message':
  case 'function_call':
  case 'custom_tool_call':
  case 'web_search_call':
  case 'tool_search_call':
  case 'tool_search_output':
  case 'program_output':
  case 'shell_call':
  case 'shell_call_output':
  case 'apply_patch_call':
    return { ...item, id: publicId };
  default:
    throw new TypeError(`Unsupported Copilot OpenAI Responses output item type '${item.type}'`);
  }
};

interface TrackedItem {
  readonly type: CopilotOutputItemType;
  readonly publicId: string;
  added: boolean;
}

export interface StreamItemState {
  readonly items: Map<number, TrackedItem>;
}

const trackedAt = (state: StreamItemState, outputIndex: number): TrackedItem => {
  const tracked = state.items.get(outputIndex);
  if (tracked === undefined) throw new TypeError(`Copilot OpenAI Responses event references output_index ${outputIndex} before output_item.added`);
  return tracked;
};

const trackObservedItem = (
  state: StreamItemState,
  outputIndex: number,
  item: OpenAIResponsesOutputItemEx,
): TrackedItem => {
  const type = copilotOutputItemType(item);
  const existing = state.items.get(outputIndex);
  if (existing === undefined) {
    const tracked: TrackedItem = { type, publicId: createPublicItemId(type), added: false };
    state.items.set(outputIndex, tracked);
    return tracked;
  }
  if (existing.type !== type) {
    throw new TypeError(`Copilot OpenAI Responses output_index ${outputIndex} changed type from ${existing.type} to ${item.type}`);
  }
  return existing;
};

const normalizeResponseOutput = (
  response: OpenAIResponsesResultEx,
  state: StreamItemState,
): OpenAIResponsesResultEx => {
  if (response.output.length === 0) return response;
  return {
    ...response,
    output: response.output.map((item, outputIndex) => {
      const tracked = trackObservedItem(state, outputIndex, item);
      return normalizeObservedItem(item, tracked.publicId);
    }),
  };
};

const ITEM_ID_EVENT_TYPES = new Set<OpenAIResponsesStreamEventEx['type']>([
  'response.content_part.added',
  'response.content_part.done',
  'response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.delta',
  'response.reasoning_summary_text.done',
  'response.reasoning_text.delta',
  'response.reasoning_text.done',
  'response.output_text.delta',
  'response.output_text.done',
  'response.output_text.annotation.added',
  'response.web_search_call.in_progress',
  'response.web_search_call.searching',
  'response.web_search_call.completed',
  'response.image_generation_call.in_progress',
  'response.image_generation_call.generating',
  'response.image_generation_call.partial_image',
  'response.image_generation_call.completed',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'response.custom_tool_call_input.delta',
  'response.custom_tool_call_input.done',
  'response.apply_patch_call_operation_diff.delta',
  'response.apply_patch_call_operation_diff.done',
]);

const NO_ITEM_ID_EVENT_TYPES = new Set<OpenAIResponsesStreamEventEx['type']>([
  'response.shell_call_command.added',
  'response.shell_call_command.delta',
  'response.shell_call_command.done',
]);

export const normalizeStreamEvent = (
  event: OpenAIResponsesStreamEventEx,
  state: StreamItemState,
): OpenAIResponsesStreamEventEx => {
  if (event.type === 'response.output_item.added') {
    const tracked = trackObservedItem(state, event.output_index, event.item);
    if (tracked.added) {
      throw new TypeError(`Copilot OpenAI Responses emitted output_item.added twice for output_index ${event.output_index}`);
    }
    tracked.added = true;
    return { ...event, item: normalizeObservedItem(event.item, tracked.publicId) };
  }

  if (event.type === 'response.output_item.done') {
    const tracked = trackObservedItem(state, event.output_index, event.item);
    return { ...event, item: normalizeObservedItem(event.item, tracked.publicId) };
  }

  if (
    event.type === 'response.queued'
    || event.type === 'response.created'
    || event.type === 'response.in_progress'
    || event.type === 'response.completed'
    || event.type === 'response.incomplete'
    || event.type === 'response.failed'
  ) {
    return { ...event, response: normalizeResponseOutput(event.response, state) };
  }

  if (event.type === 'error') return event;

  const requiresItemId = ITEM_ID_EVENT_TYPES.has(event.type);
  const permitsMissingItemId = NO_ITEM_ID_EVENT_TYPES.has(event.type);
  const hasItemId = Object.hasOwn(event, 'item_id');
  if (!requiresItemId && !permitsMissingItemId) {
    if (Object.hasOwn(event, 'item') || Object.hasOwn(event, 'response')) {
      throw new TypeError(`Unsupported Copilot OpenAI Responses stream event type '${event.type}'`);
    }
    if (!hasItemId) return event;
  } else if (permitsMissingItemId && !hasItemId) {
    return event;
  }

  const itemId: unknown = Reflect.get(event, 'item_id');
  if (typeof itemId !== 'string') {
    const reason = requiresItemId ? 'is missing item_id' : 'carries an invalid item_id extension';
    throw new TypeError(`Copilot OpenAI Responses event '${event.type}' ${reason}`);
  }
  const outputIndex: unknown = Reflect.get(event, 'output_index');
  if (typeof outputIndex !== 'number') {
    if (!requiresItemId) {
      throw new TypeError(`Copilot OpenAI Responses event '${event.type}' carries an invalid item_id extension`);
    }
    throw new TypeError(`Copilot OpenAI Responses event '${event.type}' carries item_id without output_index`);
  }
  const updated: OpenAIResponsesStreamEventEx & { item_id: string } = {
    ...event,
    item_id: trackedAt(state, outputIndex).publicId,
  };
  return updated;
};

export const normalizeCompactionResult = (
  response: OpenAIResponsesCompactionResultEx,
): OpenAIResponsesCompactionResultEx => ({
  ...response,
  output: response.output.map(item => {
    if (!isOpenAIResponsesCompactionItem(item)) return item;
    return normalizeObservedItem(item, createPublicItemId('compaction'));
  }),
});
