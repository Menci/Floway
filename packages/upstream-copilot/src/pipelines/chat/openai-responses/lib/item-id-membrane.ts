import { unwrapCopilotItemId, wrapCopilotItemId } from './item-id-carrier.ts';
import { encodeHex } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesInputItem,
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
type CarrierItem = CanonicalOpenAIResponsesInputItem | OpenAIResponsesOutputItemEx;

const copilotOutputItemType = (item: OpenAIResponsesOutputItemEx): CopilotOutputItemType => {
  if (isOpenAIResponsesCompactionItem(item)) return 'compaction';
  if (Object.hasOwn(COPILOT_OUTPUT_ITEM_POLICIES, item.type)) return item.type as CopilotOutputItemType;
  throw new TypeError(`Unsupported Copilot OpenAI Responses output item type '${item.type}'`);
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
  const type = isOpenAIResponsesCompactionItem(item) ? 'compaction' : item.type;
  if (!Object.hasOwn(COPILOT_OUTPUT_ITEM_POLICIES, type)) return item;
  const policy = COPILOT_OUTPUT_ITEM_POLICIES[type as CopilotOutputItemType];
  switch (policy.carrier) {
  case 'encrypted_content': {
    const record = item as CarrierItem & { encrypted_content?: unknown };
    return typeof record.encrypted_content === 'string'
      ? { ...item, encrypted_content: transform(record.encrypted_content) } as TItem
      : item;
  }
  case 'fingerprint': {
    const record = item as CarrierItem & { fingerprint: string };
    return { ...item, fingerprint: transform(record.fingerprint) } as TItem;
  }
  case 'agent_content': {
    const record = item as Extract<CarrierItem, { type: 'agent_message' }>;
    return {
      ...item,
      content: record.content.map(content =>
        content.type === 'encrypted_content' && typeof content.encrypted_content === 'string'
          ? { ...content, encrypted_content: transform(content.encrypted_content) }
          : content),
    } as TItem;
  }
  case null:
    return item;
  }
};

const restoreInputItem = (item: CanonicalOpenAIResponsesInputItem): CanonicalOpenAIResponsesInputItem => {
  const upstreamItemIds = new Set<string>();
  const restored = mapCarrierValues(item, value => {
    const decoded = unwrapCopilotItemId(value);
    if (decoded.kind === 'foreign') return value;
    upstreamItemIds.add(decoded.id);
    return decoded.value;
  });

  if (upstreamItemIds.size === 0) return restored;
  if (upstreamItemIds.size > 1) {
    throw new TypeError('Copilot OpenAI Responses item carries conflicting upstream ids');
  }
  return { ...restored, id: [...upstreamItemIds][0] } as CanonicalOpenAIResponsesInputItem;
};

export const restoreInputItemIds = <TPayload extends { input: CanonicalOpenAIResponsesInputItem[] }>(
  payload: TPayload,
): TPayload => ({
  ...payload,
  input: payload.input.map(restoreInputItem),
});

const carrierValueCount = (item: OpenAIResponsesOutputItemEx): number => {
  let count = 0;
  mapCarrierValues(item, value => {
    count += 1;
    return value;
  });
  return count;
};

const normalizeObservedItem = (item: OpenAIResponsesOutputItemEx, publicId: string): OpenAIResponsesOutputItemEx => {
  copilotOutputItemType(item);
  if (carrierValueCount(item) === 0) return { ...item, id: publicId } as OpenAIResponsesOutputItemEx;

  const upstreamId = 'id' in item ? item.id : undefined;
  if (typeof upstreamId !== 'string' || upstreamId.length === 0) {
    throw new TypeError(`Copilot OpenAI Responses ${item.type} item has replay state but no upstream id`);
  }
  return {
    ...mapCarrierValues(item, value => wrapCopilotItemId(value, upstreamId)),
    id: publicId,
  } as OpenAIResponsesOutputItemEx;
};

interface TrackedItem {
  readonly type: CopilotOutputItemType;
  readonly publicId: string;
  added: boolean;
}

export interface StreamItemIdState {
  readonly items: Map<number, TrackedItem>;
}

export const createStreamItemIdState = (): StreamItemIdState => ({ items: new Map() });

const trackedAt = (state: StreamItemIdState, outputIndex: number): TrackedItem => {
  const tracked = state.items.get(outputIndex);
  if (tracked === undefined) {
    throw new TypeError(`Copilot OpenAI Responses event references output_index ${outputIndex} before output_item.added`);
  }
  return tracked;
};

const trackObservedItem = (
  state: StreamItemIdState,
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
  state: StreamItemIdState,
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
  'response.reasoning.delta',
  'response.reasoning.done',
  'response.reasoning_text.delta',
  'response.reasoning_text.done',
  'response.output_text.delta',
  'response.output_text.done',
  'response.output_text.annotation.added',
  'response.refusal.delta',
  'response.refusal.done',
  'response.web_search_call.in_progress',
  'response.web_search_call.searching',
  'response.web_search_call.completed',
  'response.image_generation_call.in_progress',
  'response.image_generation_call.generating',
  'response.image_generation_call.partial_image',
  'response.image_generation_call.completed',
  'response.code_interpreter_call_code.delta',
  'response.code_interpreter_call_code.done',
  'response.code_interpreter_call.in_progress',
  'response.code_interpreter_call.interpreting',
  'response.code_interpreter_call.completed',
  'response.file_search_call.in_progress',
  'response.file_search_call.searching',
  'response.file_search_call.completed',
  'response.mcp_call_arguments.delta',
  'response.mcp_call_arguments.done',
  'response.mcp_call.in_progress',
  'response.mcp_call.completed',
  'response.mcp_call.failed',
  'response.mcp_list_tools.in_progress',
  'response.mcp_list_tools.completed',
  'response.mcp_list_tools.failed',
  'response.function_call_arguments.delta',
  'response.function_call_arguments.done',
  'response.custom_tool_call_input.delta',
  'response.custom_tool_call_input.done',
  'response.shell_call_output_content.delta',
  'response.shell_call_output_content.done',
  'response.apply_patch_call_operation_diff.delta',
  'response.apply_patch_call_operation_diff.done',
  'response.compaction.compacting',
  'response.output_item.interrupted',
]);

const NO_ITEM_ID_EVENT_TYPES = new Set<OpenAIResponsesStreamEventEx['type']>([
  'response.shell_call_command.added',
  'response.shell_call_command.delta',
  'response.shell_call_command.done',
]);

export const normalizeStreamEvent = (
  event: OpenAIResponsesStreamEventEx,
  state: StreamItemIdState,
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
  const carrier = event as OpenAIResponsesStreamEventEx & { item_id?: unknown; output_index?: unknown };
  const requiresItemId = ITEM_ID_EVENT_TYPES.has(event.type);
  const permitsMissingItemId = NO_ITEM_ID_EVENT_TYPES.has(event.type);
  if (!requiresItemId && !permitsMissingItemId) {
    if (Object.hasOwn(event, 'item') || Object.hasOwn(event, 'response')) {
      throw new TypeError(`Unsupported Copilot OpenAI Responses stream event type '${event.type}'`);
    }
    if (!Object.hasOwn(carrier, 'item_id')) return event;
  } else if (permitsMissingItemId && !Object.hasOwn(carrier, 'item_id')) {
    return event;
  }
  if (typeof carrier.item_id !== 'string') {
    const reason = requiresItemId ? 'is missing item_id' : 'carries an invalid item_id extension';
    throw new TypeError(`Copilot OpenAI Responses event '${event.type}' ${reason}`);
  }
  if (typeof carrier.output_index !== 'number') {
    if (!requiresItemId) {
      throw new TypeError(`Copilot OpenAI Responses event '${event.type}' carries an invalid item_id extension`);
    }
    throw new TypeError(`Copilot OpenAI Responses event '${event.type}' carries item_id without output_index`);
  }
  return { ...carrier, item_id: trackedAt(state, carrier.output_index).publicId } as OpenAIResponsesStreamEventEx;
};

// Synthesized compaction streams carry retained user/assistant messages whose
// client-safe IDs were freshly minted alongside raw Copilot compaction items.
// Rewrite only compaction items while sharing `StreamItemIdState` across
// `output_item.added`, `output_item.done`, and terminal `response` snapshots so
// every frame advertises the same public `cmp_*` ID.
export const normalizeCompactionStreamEvent = (
  event: OpenAIResponsesStreamEventEx,
  state: StreamItemIdState,
): OpenAIResponsesStreamEventEx => {
  if (event.type === 'response.output_item.added') {
    if (!isOpenAIResponsesCompactionItem(event.item)) return event;
    const tracked = trackObservedItem(state, event.output_index, event.item);
    if (tracked.added) {
      throw new TypeError(`Copilot OpenAI Responses emitted output_item.added twice for output_index ${event.output_index}`);
    }
    tracked.added = true;
    return { ...event, item: normalizeObservedItem(event.item, tracked.publicId) };
  }

  if (event.type === 'response.output_item.done') {
    if (!isOpenAIResponsesCompactionItem(event.item)) return event;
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
    if (event.response.output.length === 0) return event;
    return {
      ...event,
      response: {
        ...event.response,
        output: event.response.output.map((item, outputIndex) => {
          if (!isOpenAIResponsesCompactionItem(item)) return item;
          const tracked = trackObservedItem(state, outputIndex, item);
          return normalizeObservedItem(item, tracked.publicId);
        }),
      },
    };
  }

  return event;
};
