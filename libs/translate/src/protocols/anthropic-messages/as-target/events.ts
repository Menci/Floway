import type { ToolNameContext } from '../../../composition/request/tool-names.ts';
import { createIRBuilder, type IRItemHandle, type IRPartHandle } from '../../../ir/output/builder.ts';
import type { IRRecord } from '../../../ir/output/records.ts';
import type { IROutputSourceCitation } from '../../../ir/output/types.ts';
import { unwrapCustomToolInput } from '../../../lowering/custom-tool.ts';
import type { RoundTripReader } from '../../../round-trip/reader.ts';
import { appendReadField, createReadFieldState, type ReadFieldState, type ReadFieldStates } from '../../../round-trip/reference/reference-builder.ts';
import { requireJSONObject } from '../../../shared/json/object.ts';
import { unwrapToolArguments } from '../../../shared/tool-schema-envelope.ts';
import type { AnthropicMessagesInputAssistantTurnState } from './assistant-turn.ts';
import { anthropicMessagesErrorFromEvent } from './error.ts';
import { type AnthropicMessagesInputCounts, usageToIR } from './usage.ts';
import { readSafeJsonInteger, requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import {
  type AnthropicMessagesAssistantContentBlock,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesTextCitation,
  type AnthropicMessagesUsageDeltaEx,
  createAnthropicMessagesEventAccumulator,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';

const messagesCitationToIR = (citation: AnthropicMessagesTextCitation): IROutputSourceCitation | undefined => {
  const isSearchLocation = citation.type === 'web_search_result_location' || citation.type === 'search_result_location';
  const source = citation.type === 'web_search_result_location' ? citation.url
    : citation.type === 'search_result_location' ? citation.source : citation.file_id ?? undefined;
  const label = isSearchLocation ? citation.title : citation.document_title;
  const citedText = typeof citation.cited_text === 'string' && citation.cited_text !== '' ? citation.cited_text : undefined;
  const pageRange = citation.type === 'page_location'
    ? (() => {
        const start = readSafeJsonInteger(citation.start_page_number);
        const end = readSafeJsonInteger(citation.end_page_number);
        return start !== undefined && end !== undefined
          ? { start_one_based: start, end_one_based_exclusive: end }
          : undefined;
      })()
    : undefined;
  const shared = {
    type: 'source_citation' as const,
    ...(label == null ? {} : { source_label: label }),
    ...(pageRange === undefined ? {} : { source_page_range: pageRange }),
  };
  if (citation.type === 'web_search_result_location') {
    return {
      ...shared,
      source_kind: 'url',
      source: citation.url,
      ...(citedText === undefined ? {} : { source_text: citedText }),
    };
  }
  const sourceKind = citation.type === 'search_result_location' ? 'search_result' : 'document';
  if (source !== undefined) {
    return {
      ...shared,
      source_kind: sourceKind,
      source,
      ...(citedText === undefined ? {} : { source_text: citedText }),
    };
  }
  if (citedText !== undefined) {
    return {
      ...shared,
      source_kind: sourceKind,
      source_text: citedText,
    };
  }
  return undefined;
};

// Blocks that open no IR item; their content is not translated.
const UNTRANSLATED_BLOCK_TYPES: readonly string[] = [
  'redacted_thinking',
  'server_tool_use',
  'web_search_tool_result',
  'web_fetch_tool_result',
  'code_execution_tool_result',
  'bash_code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'container_upload',
];

type MessagesBlockFieldState = NonNullable<NonNullable<AnthropicMessagesInputAssistantTurnState<ReadFieldStates>['content']>[number]>;

interface MessagesBlockState {
  readonly item: IRItemHandle | undefined;
  readonly part: IRPartHandle | undefined;
  readonly tool: 'function' | 'enveloped' | 'custom' | undefined;
  annotationCount: number | undefined;
  textField: ReadFieldState<'text'> | undefined;
  jsonField?: ReadFieldState<'json'>;
  fieldState: MessagesBlockFieldState | undefined;
  wrappedInput: string;
}

export const readAnthropicMessagesEvents = async function* (
  frames: AsyncIterable<ProtocolFrame<AnthropicMessagesStreamEventEx>>,
  options: Partial<ToolNameContext> & {
    envelopedFunctionToolNames?: ReadonlySet<string>;
    roundTrip: RoundTripReader<'anthropicMessages'>;
  },
): AsyncGenerator<IRRecord> {
  const ir = createIRBuilder();
  const blocks = new Map<number, MessagesBlockState>();
  const blockStates = new Map<number, MessagesBlockState>();
  const nativeAccumulator = createAnthropicMessagesEventAccumulator();
  let started = false;
  let finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' = 'stop';
  let finished = false;

  const inputCounts: AnthropicMessagesInputCounts = {};
  const assignUsage = (usage: Partial<AnthropicMessagesUsageDeltaEx> | null | undefined): void => {
    ir.usage(usageToIR(usage, inputCounts));
    const tier = usage?.speed === 'fast' ? 'fast' : usage?.service_tier;
    if (typeof tier === 'string') ir.assign(['service_tier'], tier);
  };

  const openBlock = (index: number, block: AnthropicMessagesAssistantContentBlock): void => {
    if (blocks.has(index)) throw new Error(`Duplicate Messages content_block_start at index ${index}`);
    let item: IRItemHandle | undefined;
    let part: IRPartHandle | undefined;
    let annotationCount: number | undefined;
    let tool: MessagesBlockState['tool'];
    let textField: ReadFieldState<'text'> | undefined;
    if (block.type === 'fallback') {
      ir.assign(['model'], block.to.model);
    } else if (block.type === 'text') {
      item = ir.item(0, { type: 'message', content: [] });
      const annotations = block.citations === undefined ? undefined : block.citations === null ? null : block.citations.flatMap(citation => {
        const converted = messagesCitationToIR(citation);
        return converted === undefined ? [] : [converted];
      });
      part = item.part({ type: 'text', text: '', ...(annotations === undefined ? {} : { annotations }) });
      annotationCount = Array.isArray(annotations) ? annotations.length : undefined;
      if (block.text !== '') {
        textField = createReadFieldState('text');
        part.append('text', block.text, [appendReadField(options.roundTrip.builder, textField, block.text)]);
      }
    } else if (block.type === 'thinking') {
      item = ir.item(0, { type: 'reasoning', summary: [''] });
      if (block.thinking !== '') {
        textField = createReadFieldState('text');
        item.append(['summary', 0], block.thinking, [appendReadField(options.roundTrip.builder, textField, block.thinking)]);
      }
    } else if (block.type === 'tool_use') {
      tool = options.customToolNames?.has(block.name) === true ? 'custom'
        : options.envelopedFunctionToolNames?.has(block.name) === true ? 'enveloped' : 'function';
      // Restore allocated names, including bare names renamed to avoid collisions.
      const identity = options.originalToolNames?.get(block.name);
      const naming = identity ?? { name: block.name };
      item = ir.item(0, tool === 'custom'
        ? { type: 'custom_tool_call', call_id: block.id, ...naming, input: '' }
        : { type: 'function_call', call_id: block.id, ...naming, arguments: '' });
    } else if (!UNTRANSLATED_BLOCK_TYPES.includes(block.type)) {
      throw new TypeError(`Cannot translate Messages content block ${block.type}`);
    }
    const state: MessagesBlockState = {
      item, part, tool, annotationCount, wrappedInput: '', textField,
      fieldState: textField === undefined ? undefined : block.type === 'text' ? { text: textField } : { thinking: textField },
    };
    blocks.set(index, state);
    blockStates.set(index, state);
  };

  for await (const frame of frames) {
    if (frame.type === 'done') throw new Error('Messages done arrived without message_stop');
    const e = frame.event;
    if (e.type !== 'error') nativeAccumulator.accept(e);
    switch (e.type) {
    case 'message_start':
      if (started) throw new Error('Duplicate Messages message_start');
      if (typeof e.message.id !== 'string') throw new TypeError('Messages message_start requires an id');
      if (typeof e.message.model !== 'string') throw new TypeError('Messages message_start requires a model');
      ir.choice(0);
      ir.assign(['model'], e.message.model);
      assignUsage(e.message.usage);
      ir.event({ type: 'start', id: e.message.id });
      started = true;
      break;
    case 'content_block_start': {
      if (!started) throw new Error('Messages content_block_start arrived before message_start');
      const index = requireNonNegativeSafeJsonInteger(e.index, 'Messages content_block_start index');
      openBlock(index, e.content_block);
      break;
    }
    case 'content_block_delta': {
      const index = requireNonNegativeSafeJsonInteger(e.index, 'Messages content_block_delta index');
      const block = blocks.get(index);
      if (block === undefined) throw new Error('Messages delta arrived before content_block_start');
      const d = e.delta;
      if (block.item === undefined) break;
      switch (d.type) {
      case 'text_delta':
        if (d.text !== '') {
          if (block.textField === undefined) {
            block.textField = createReadFieldState('text');
            block.fieldState = { text: block.textField };
          }
          const partId = appendReadField(options.roundTrip.builder, block.textField, d.text);
          if (block.part === undefined) block.item.append(['content', 0, 'text'], d.text, [partId]);
          else block.part.append('text', d.text, [partId]);
        }
        break;
      case 'thinking_delta':
        if (d.thinking !== '') {
          if (block.textField === undefined) {
            block.textField = createReadFieldState('text');
            block.fieldState = { thinking: block.textField };
          }
          block.item.append(['summary', 0], d.thinking, [appendReadField(options.roundTrip.builder, block.textField, d.thinking)]);
        }
        break;
      case 'signature_delta': break;
      case 'input_json_delta':
        if (d.partial_json === '') break;
        if (block.tool === 'custom' || block.tool === 'enveloped') {
          block.wrappedInput += d.partial_json;
          break;
        }
        if (block.jsonField === undefined) {
          block.jsonField = createReadFieldState('json');
          block.fieldState = { input: block.jsonField };
        }
        block.item.append('arguments', d.partial_json, [appendReadField(options.roundTrip.builder, block.jsonField, d.partial_json)]);
        break;
      case 'citations_delta': {
        if (block.part === undefined) throw new TypeError('Messages citation requires a text block');
        const annotation = messagesCitationToIR(d.citation);
        if (annotation === undefined) break;
        if (block.annotationCount === undefined) {
          block.part.assign('annotations', [annotation]);
          block.annotationCount = 1;
        } else {
          block.part.assign(['annotations', block.annotationCount], annotation);
          block.annotationCount++;
        }
        break;
      }
      default: throw new TypeError(`Cannot translate Messages delta ${d.type}`);
      }
      break;
    }
    case 'content_block_stop': {
      const index = requireNonNegativeSafeJsonInteger(e.index, 'Messages content_block_stop index');
      const block = blocks.get(index);
      if (block === undefined) throw new Error('Messages content_block_stop arrived before content_block_start');
      blocks.delete(index);
      if (block.item !== undefined) {
        if (block.tool === 'custom') {
          const nativeBlock = nativeAccumulator.contentBlock(index);
          if (nativeBlock?.type !== 'tool_use') throw new TypeError('Expected a Messages tool_use block');
          const nativeObject = requireJSONObject(nativeBlock.input);
          const nativeInput = nativeObject.input;
          const wrapped = block.wrappedInput === ''
            ? Object.keys(nativeObject).length === 0 ? '' : JSON.stringify(nativeObject)
            : block.wrappedInput;
          const input = unwrapCustomToolInput(wrapped);
          if (input !== '') {
            if (input === nativeInput) {
              const field = createReadFieldState('text');
              block.fieldState = { input: { input: field } };
              block.item.append('input', input, [appendReadField(options.roundTrip.builder, field, input)]);
            } else {
              block.item.append('input', input);
            }
          }
        } else if (block.tool === 'enveloped' || (block.tool === 'function' && block.jsonField === undefined)) {
          let input = block.wrappedInput;
          if (input === '') {
            const nativeBlock = nativeAccumulator.contentBlock(index);
            if (nativeBlock?.type !== 'tool_use') throw new TypeError('Expected a Messages tool_use block');
            input = JSON.stringify(requireJSONObject(nativeBlock.input));
          }
          if (block.tool === 'enveloped') {
            const { json, objectArgument } = unwrapToolArguments(input);
            if (objectArgument) {
              // Only the inner object appears in the source turn and can be referenced on replay.
              const field = createReadFieldState('json');
              block.fieldState = { input: { arguments: field } };
              block.item.append('arguments', json, [appendReadField(options.roundTrip.builder, field, json)]);
            } else {
              block.item.append('arguments', json);
            }
          } else {
            block.item.append('arguments', input);
          }
        }
        block.item.end();
      }
      break;
    }
    case 'message_delta':
      if (!started) throw new Error('Messages message_delta arrived before message_start');
      assignUsage(e.usage);
      if (e.delta.stop_reason === 'compaction') throw new TypeError('Cannot translate Messages compaction stop');
      if (e.delta.stop_reason === 'refusal') {
        ir.choice(0).assign('refusal_details', {
          category: e.delta.stop_details?.category ?? null,
          explanation: e.delta.stop_details?.explanation ?? null,
        });
      }
      if (e.delta.stop_reason != null) {
        const stopReason = e.delta.stop_reason;
        finishReason = stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded' ? 'length'
          : stopReason === 'tool_use' ? 'tool_calls'
            : stopReason === 'refusal' ? 'content_filter' : 'stop';
      }
      break;
    case 'message_stop': {
      if (!started) throw new Error('Messages message_stop arrived before message_start');
      if (blocks.size > 0) throw new Error('Messages message_stop arrived with open content blocks');
      const nativeResult = nativeAccumulator.result();
      const contentFields: NonNullable<AnthropicMessagesInputAssistantTurnState<ReadFieldStates>['content']> = [];
      contentFields.length = nativeResult.content.length;
      [...blockStates.entries()].toSorted(([left], [right]) => left - right).forEach(([, block], index) => {
        if (block.fieldState !== undefined) contentFields[index] = block.fieldState;
      });
      const content = nativeResult.content.map(block => block.type === 'tool_use' ? { ...block, input: requireJSONObject(block.input) } : block);
      options.roundTrip.onAssistantTurn(0, { role: 'assistant', content }, { content: contentFields });
      ir.choice(0).end(finishReason);
      ir.event({ type: 'finish', status: finishReason === 'length' ? 'incomplete' : 'completed' });
      finished = true;
      break;
    }
    case 'error':
      ir.event({ type: 'error', error: anthropicMessagesErrorFromEvent(e) });
      yield* ir.drain();
      return;
    case 'ping':
      ir.event({ type: 'ping' });
      break;
    }
    yield* ir.drain();
    if (finished) return;
  }
  throw new Error('Messages stream ended without message_stop');
};
