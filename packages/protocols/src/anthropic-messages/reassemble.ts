import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesRefusalStopDetails,
  AnthropicMessagesResult,
  AnthropicMessagesStreamEventEx,
  AnthropicMessagesTextCitation,
  AnthropicMessagesUsage,
  AnthropicMessagesUsageDelta,
} from './index.ts';
import { cloneAnthropicMessagesUsageIterations, splitAnthropicMessagesCacheCreationTokens, usageDeltaKeys } from './usage.ts';
import { parsePartialJSONWithRawNumbers } from '../common/json.ts';
import { captureExtras } from '../common/reassemble-extras.ts';

const normalizeAnthropicMessagesTextCitations = (value: AnthropicMessagesTextCitation[] | null | undefined): AnthropicMessagesTextCitation[] => value == null ? [] : [...value];

type AnthropicMessagesTextBlockAccumulator = {
  type: 'text';
  text: string;
  citations: AnthropicMessagesTextCitation[];
};

type AnthropicMessagesToolUseBlockAccumulator = Extract<AnthropicMessagesAssistantContentBlock, { type: 'tool_use' | 'server_tool_use' }> & { inputJson: string; parsedInputJson: string };
type AnthropicMessagesBlockAccumulator = (AnthropicMessagesTextBlockAccumulator | AnthropicMessagesToolUseBlockAccumulator | Exclude<AnthropicMessagesAssistantContentBlock, { type: 'text' | 'tool_use' | 'server_tool_use' }>) & { extras?: Record<string, unknown> };

// Field-fidelity contract — see {@link captureExtras}. Anything an upstream
// emits on `message_start.message`, on a `content_block`, or on the assembled
// result top-level beyond the typed schema below survives by default.
const KNOWN_MESSAGE_KEYS = new Set(['id', 'type', 'role', 'content', 'model', 'stop_reason', 'stop_details', 'stop_sequence', 'usage']);
const KNOWN_BLOCK_KEYS_BY_TYPE: Record<string, ReadonlySet<string>> = {
  text: new Set(['type', 'text', 'citations']),
  tool_use: new Set(['type', 'id', 'name', 'input']),
  thinking: new Set(['type', 'thinking', 'signature']),
  redacted_thinking: new Set(['type', 'data']),
  compaction: new Set(['type', 'content', 'encrypted_content']),
  server_tool_use: new Set(['type', 'id', 'name', 'input']),
  web_search_tool_result: new Set(['type', 'tool_use_id', 'content']),
  fallback: new Set(['type', 'from', 'to', 'trigger']),
};
const FALLBACK_BLOCK_KNOWN = new Set(['type']);

const applyAnthropicMessagesUsageDelta = (usage: AnthropicMessagesUsage, update: AnthropicMessagesUsageDelta | undefined): void => {
  if (!update) return;
  for (const key of usageDeltaKeys) {
    const value = update[key];
    if (value != null) Object.defineProperty(usage, key, {
      value: key === 'iterations' ? cloneAnthropicMessagesUsageIterations(update.iterations!) : value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
};

const createBlockAccumulator = (event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_start' }>): AnthropicMessagesBlockAccumulator => {
  const block = event.content_block;
  const rawBlock = block as unknown as Record<string, unknown>;
  const knownKeys = KNOWN_BLOCK_KEYS_BY_TYPE[block.type] ?? FALLBACK_BLOCK_KNOWN;
  const extras: Record<string, unknown> = Object.create(null);
  captureExtras(rawBlock, knownKeys, extras);
  const withExtras = <T extends AnthropicMessagesBlockAccumulator>(acc: T): T =>
    Object.keys(extras).length > 0 ? Object.assign(acc, { extras }) : acc;

  if (block.type === 'text') return withExtras({ type: 'text', text: block.text, citations: normalizeAnthropicMessagesTextCitations(block.citations) });
  if (block.type === 'tool_use' || block.type === 'server_tool_use') return withExtras({ ...block, inputJson: '', parsedInputJson: '' });
  return withExtras({ ...block });
};

const applyBlockDelta = (block: AnthropicMessagesBlockAccumulator | undefined, event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }>): void => {
  if (!block) return;

  switch (event.delta.type) {
  case 'text_delta':
    if (block.type !== 'text') return;
    block.text += event.delta.text ?? '';
    return;
  case 'citations_delta': {
    if (block.type !== 'text') return;
    block.citations.push(event.delta.citation);
    return;
  }
  case 'input_json_delta':
    if (block.type !== 'tool_use' && block.type !== 'server_tool_use') return;
    block.inputJson += event.delta.partial_json ?? '';
    return;
  case 'thinking_delta':
    if (block.type !== 'thinking') return;
    block.thinking += event.delta.thinking ?? '';
    return;
  case 'compaction_delta':
    if (block.type !== 'compaction') return;
    block.content = event.delta.content;
    if (event.delta.encrypted_content !== undefined) block.encrypted_content = event.delta.encrypted_content;
    return;
  case 'signature_delta':
    if (block.type !== 'thinking') return;
    block.signature = event.delta.signature;
    return;
  }
};

// The native SDK memoizes partial input by its raw buffer, regardless of stop reason.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/2979ed5cef4b2f059b95af23e08728c01e588f86/src/internal/message-stream-utils.ts#L6-L28
const finalizeToolUseInput = (block: AnthropicMessagesBlockAccumulator | undefined): void => {
  if ((block?.type !== 'tool_use' && block?.type !== 'server_tool_use') || block.inputJson === block.parsedInputJson) return;

  block.input = parsePartialJSONWithRawNumbers(block.inputJson);
  block.parsedInputJson = block.inputJson;
};

const finalizeContentBlock = (block: AnthropicMessagesBlockAccumulator): AnthropicMessagesAssistantContentBlock => {
  const extras = block.extras;
  const withExtras = <T extends AnthropicMessagesAssistantContentBlock>(b: T): T =>
    extras && Object.keys(extras).length > 0 ? ({ ...b, ...extras } as T) : b;

  switch (block.type) {
  case 'text': {
    const { citations, extras: _extras, ...textBlock } = block;
    return withExtras({ ...textBlock, citations: citations.length > 0 ? citations : null } as AnthropicMessagesAssistantContentBlock);
  }
  case 'tool_use':
  case 'server_tool_use': {
    const { inputJson: _inputJson, parsedInputJson: _parsedInputJson, extras: _extras, ...toolUseBlock } = block;
    return withExtras(toolUseBlock as AnthropicMessagesAssistantContentBlock);
  }
  default: {
    const { extras: _extras, ...rest } = block;
    return withExtras(rest as AnthropicMessagesAssistantContentBlock);
  }
  }
};

export interface AnthropicMessagesEventAccumulator {
  accept: (event: AnthropicMessagesStreamEventEx) => void;
  contentBlock: (index: number) => AnthropicMessagesAssistantContentBlock | undefined;
  result: () => AnthropicMessagesResult;
}

export const createAnthropicMessagesEventAccumulator = (): AnthropicMessagesEventAccumulator => {
  let id = '';
  let model = '';
  let usage: AnthropicMessagesUsage | undefined;

  let stopReason: AnthropicMessagesResult['stop_reason'] = null;
  let stopDetails: AnthropicMessagesRefusalStopDetails | null = null;
  let stopSequence: string | null = null;

  const blocks: Array<AnthropicMessagesBlockAccumulator | undefined> = [];
  const resultExtras: Record<string, unknown> = Object.create(null);

  const accept = (event: AnthropicMessagesStreamEventEx): void => {
    switch (event.type) {
    case 'message_start':
      id = event.message.id;
      model = event.message.model;
      stopDetails = event.message.stop_details;
      usage = { ...event.message.usage };
      captureExtras(event.message as unknown as Record<string, unknown>, KNOWN_MESSAGE_KEYS, resultExtras);
      break;
    case 'content_block_start':
      blocks[event.index] = createBlockAccumulator(event);
      break;
    case 'content_block_delta':
      applyBlockDelta(blocks[event.index], event);
      break;
    case 'content_block_stop':
      finalizeToolUseInput(blocks[event.index]);
      break;
    case 'message_delta':
      if (event.delta.stop_reason != null) {
        stopReason = event.delta.stop_reason;
      }
      if ('stop_details' in event.delta) {
        stopDetails = event.delta.stop_details;
      }
      if ('stop_sequence' in event.delta) {
        stopSequence = event.delta.stop_sequence as string | null;
      }
      if (usage === undefined) throw new Error('Messages message_delta arrived before message_start');
      const deltaUsage = event.usage;
      applyAnthropicMessagesUsageDelta(usage, deltaUsage);
      if (deltaUsage?.cache_creation !== undefined) {
        if (deltaUsage.cache_creation === null) usage.cache_creation = null;
        else {
          const flat = usage.cache_creation_input_tokens;
          const w5m = deltaUsage.cache_creation.ephemeral_5m_input_tokens;
          const w1h = deltaUsage.cache_creation.ephemeral_1h_input_tokens;
          const isNonNegInt = (value: number | null | undefined): value is number =>
            value !== null && value !== undefined && Number.isSafeInteger(value) && value >= 0;
          const consistent = (flat === null || isNonNegInt(flat))
            && (w5m === undefined || isNonNegInt(w5m))
            && (w1h === undefined || isNonNegInt(w1h))
            && (flat === null
              || (w5m !== undefined && w1h !== undefined
                ? w5m + w1h === flat
                : w5m !== undefined
                  ? w5m <= flat
                  : w1h !== undefined
                    ? w1h <= flat
                    : true));
          if (consistent) {
            const tokens = splitAnthropicMessagesCacheCreationTokens({
              cache_creation: deltaUsage.cache_creation,
              ...(flat === null ? {} : { cache_creation_input_tokens: flat }),
            });
            usage.cache_creation = {
              ephemeral_5m_input_tokens: tokens.cacheWrite,
              ephemeral_1h_input_tokens: tokens.cacheWrite1h,
            };
          } else if (isNonNegInt(w5m) || isNonNegInt(w1h)) {
            usage.cache_creation = {
              ephemeral_5m_input_tokens: isNonNegInt(w5m) ? w5m : 0,
              ephemeral_1h_input_tokens: isNonNegInt(w1h) ? w1h : 0,
            };
          } else if (isNonNegInt(flat)) {
            usage.cache_creation = { ephemeral_5m_input_tokens: flat, ephemeral_1h_input_tokens: 0 };
          } else {
            usage.cache_creation = null;
          }
        }
      }
      if (deltaUsage?.service_tier != null) usage.service_tier = deltaUsage.service_tier;
      if (deltaUsage?.speed != null) usage.speed = deltaUsage.speed;
      if (deltaUsage?.inference_geo != null) usage.inference_geo = deltaUsage.inference_geo;
      break;
    case 'error':
      throw new Error(`Upstream SSE error: ${event.error?.type ?? 'unknown'}: ${event.error?.message ?? JSON.stringify(event)}`);
    case 'message_stop':
      for (const block of blocks) {
        finalizeToolUseInput(block);
      }
      break;
    case 'ping':
      break;
    }
  };

  const contentBlock = (index: number): AnthropicMessagesAssistantContentBlock | undefined => {
    const block = blocks[index];
    return block === undefined ? undefined : finalizeContentBlock(block);
  };

  const result = (): AnthropicMessagesResult => {
    if (usage === undefined) throw new Error('Messages stream ended without message_start');
    const content = blocks.flatMap((block): AnthropicMessagesAssistantContentBlock[] => (block ? [finalizeContentBlock(block)] : []));

    return {
      id,
      type: 'message',
      role: 'assistant',
      content,
      model,
      stop_reason: stopReason,
      stop_details: stopDetails,
      container: null,
      diagnostics: null,
      stop_sequence: stopSequence,
      usage,
      ...resultExtras,
    } as AnthropicMessagesResult;
  };

  return { accept, contentBlock, result };
};

export async function reassembleAnthropicMessagesEvents(events: AsyncIterable<AnthropicMessagesStreamEventEx>): Promise<AnthropicMessagesResult> {
  const accumulator = createAnthropicMessagesEventAccumulator();
  for await (const event of events) accumulator.accept(event);
  return accumulator.result();
}
