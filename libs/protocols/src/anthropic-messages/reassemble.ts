import { captureExtras } from '../common/reassemble-extras.ts';
import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesErrorEventEx,
  AnthropicMessagesRefusalStopDetails,
  AnthropicMessagesResult,
  AnthropicMessagesStreamEventEx,
  AnthropicMessagesTextCitation,
  AnthropicMessagesUsage,
  AnthropicMessagesUsageDelta,
} from './index.ts';
import { cloneAnthropicMessagesUsageIterations, splitAnthropicMessagesCacheCreationTokens, usageDeltaKeys } from './usage.ts';
import { isJsonObject, parsePartialJSONWithRawNumbers, readFiniteJsonNumber, readSafeJsonInteger } from '@floway-dev/json-shared';

export const isAnthropicMessagesErrorEvent = (value: unknown): value is AnthropicMessagesErrorEventEx =>
  isJsonObject(value)
  && value.type === 'error'
  && isJsonObject(value.error)
  && typeof value.error.type === 'string'
  && typeof value.error.message === 'string';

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
  const knownKeys = KNOWN_BLOCK_KEYS_BY_TYPE[block.type] ?? FALLBACK_BLOCK_KNOWN;
  const extras: Record<string, unknown> = Object.create(null);
  captureExtras(block, knownKeys, extras);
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
      captureExtras(event.message, KNOWN_MESSAGE_KEYS, resultExtras);
      break;
    case 'content_block_start': {
      const index = readSafeJsonInteger(event.index);
      if (index === undefined || index < 0) throw new RangeError(`Invalid Anthropic content_block_start index: ${String(event.index)}`);
      blocks[index] = createBlockAccumulator(event);
      break;
    }
    case 'content_block_delta': {
      const index = readSafeJsonInteger(event.index);
      if (index === undefined || index < 0) throw new RangeError(`Invalid Anthropic content_block_delta index: ${String(event.index)}`);
      applyBlockDelta(blocks[index], event);
      break;
    }
    case 'content_block_stop': {
      const index = readSafeJsonInteger(event.index);
      if (index === undefined || index < 0) throw new RangeError(`Invalid Anthropic content_block_stop index: ${String(event.index)}`);
      finalizeToolUseInput(blocks[index]);
      break;
    }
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
          const flat = readFiniteJsonNumber(usage.cache_creation_input_tokens);
          const m5 = readFiniteJsonNumber(deltaUsage.cache_creation.ephemeral_5m_input_tokens);
          const h1 = readFiniteJsonNumber(deltaUsage.cache_creation.ephemeral_1h_input_tokens);
          const tokens = splitAnthropicMessagesCacheCreationTokens({
            cache_creation: {
              ...(m5 === undefined ? {} : { ephemeral_5m_input_tokens: m5 }),
              ...(h1 === undefined ? {} : { ephemeral_1h_input_tokens: h1 }),
            },
            ...(flat === undefined ? {} : { cache_creation_input_tokens: flat }),
          });
          usage.cache_creation = { ephemeral_5m_input_tokens: tokens.cacheWrite, ephemeral_1h_input_tokens: tokens.cacheWrite1h };
        }
      }
      if (deltaUsage?.service_tier != null) usage.service_tier = deltaUsage.service_tier;
      if (deltaUsage?.speed != null) usage.speed = deltaUsage.speed;
      if (deltaUsage?.inference_geo != null) usage.inference_geo = deltaUsage.inference_geo;
      break;
    case 'error':
      throw new Error(
        isAnthropicMessagesErrorEvent(event)
          ? `${event.error.type}: ${event.error.message}`
          : `Upstream SSE error: ${JSON.stringify(event)}`,
        { cause: event },
      );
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
