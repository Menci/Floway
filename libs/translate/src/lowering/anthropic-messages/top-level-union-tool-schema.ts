import { TranslateInputException } from '../../shared/input-error.ts';
import { isPlainJSONObject } from '../../shared/json/object.ts';
import {
  envelopeRootToolSchema,
  hasRootToolSchemaCombinator,
  unwrapToolArguments,
} from '../../shared/tool-schema-envelope.ts';
import type { LoweringStreamRestorer, LowerRequestResult } from '../types.ts';
import { requireNonNegativeSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';

export type LowerAnthropicMessagesTopLevelUnionToolSchemasResult<TText extends TextValue = string> = LowerRequestResult<
  AnthropicMessagesPayload<TText>,
  AnthropicMessagesStreamEventEx
>;

const createStreamRestorer = (
  envelopedToolNames: ReadonlySet<string>,
): LoweringStreamRestorer<AnthropicMessagesStreamEventEx> => {
  const openBlocks = new Map<number, { readonly startInput: unknown; partialJson: string }>();

  return {
    push: event => {
      if (event.type === 'content_block_start') {
        const index = requireNonNegativeSafeJsonInteger(event.index, 'Messages content_block_start index');
        const block = event.content_block;
        if (block.type === 'tool_use' && envelopedToolNames.has(block.name)) {
          openBlocks.set(index, { startInput: block.input, partialJson: '' });
          return [{
            ...event,
            content_block: { ...block, input: {} },
          }];
        }
        return [event];
      }

      if (event.type === 'content_block_delta') {
        const index = requireNonNegativeSafeJsonInteger(event.index, 'Messages content_block_delta index');
        const state = openBlocks.get(index);
        if (state !== undefined && event.delta.type === 'input_json_delta') {
          state.partialJson += event.delta.partial_json;
          return [];
        }
        return [event];
      }

      if (event.type === 'content_block_stop') {
        const index = requireNonNegativeSafeJsonInteger(event.index, 'Messages content_block_stop index');
        const state = openBlocks.get(index);
        if (state !== undefined) {
          openBlocks.delete(index);
          const wrapped = state.partialJson !== ''
            ? state.partialJson
            : isPlainJSONObject(state.startInput) && Object.keys(state.startInput).length > 0
              ? JSON.stringify(state.startInput)
              : '';
          if (wrapped === '') return [event];
          const { json } = unwrapToolArguments(wrapped);
          return [
            {
              type: 'content_block_delta',
              index: event.index,
              delta: { type: 'input_json_delta', partial_json: json },
            },
            event,
          ];
        }
        return [event];
      }

      return [event];
    },
    flush: () => [],
  };
};

// Same-protocol counterpart to `envelopeRootToolSchemas` in cross-protocol
// translation: wraps root combinator (`oneOf` / `anyOf` / `allOf`) client tool
// `input_schema` definitions and matching historical `tool_use` inputs in
// `{ arguments: ... }`, then unwraps streamed `tool_use` JSON on egress.
export const lowerAnthropicMessagesTopLevelUnionToolSchemas = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
): LowerAnthropicMessagesTopLevelUnionToolSchemasResult<TText> => {
  const tools = payload.tools;
  if (tools === undefined || tools.length === 0) return { kind: 'unchanged' };

  const envelopedNames = new Set<string>();
  for (const tool of tools) {
    if ('input_schema' in tool && isPlainJSONObject(tool.input_schema) && hasRootToolSchemaCombinator(tool.input_schema)) {
      envelopedNames.add(tool.name);
    }
  }
  if (envelopedNames.size === 0) return { kind: 'unchanged' };

  let rewrittenTools: NonNullable<AnthropicMessagesPayload<TText>['tools']>;
  try {
    rewrittenTools = tools.map(tool => {
      if ('input_schema' in tool && envelopedNames.has(tool.name) && isPlainJSONObject(tool.input_schema)) {
        return {
          ...tool,
          input_schema: envelopeRootToolSchema(tool.input_schema),
        } as typeof tool;
      }
      return tool;
    });
  } catch (error) {
    if (error instanceof TranslateInputException) {
      return { kind: 'error', message: error.message, param: 'tools' };
    }
    throw error;
  }

  let messagesMutated = false;
  const rewrittenMessages = payload.messages.map((message): AnthropicMessagesMessage<TText> => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message;
    let blocksMutated = false;
    const content = message.content.map(block => {
      if (block.type === 'tool_use' && envelopedNames.has(block.name)) {
        blocksMutated = true;
        return { ...block, input: { arguments: block.input } };
      }
      return block;
    });
    if (!blocksMutated) return message;
    messagesMutated = true;
    return { ...message, content };
  });

  return {
    kind: 'rewritten',
    payload: {
      ...payload,
      tools: rewrittenTools,
      ...(messagesMutated ? { messages: rewrittenMessages } : {}),
    },
    createStreamRestorer: () => createStreamRestorer(envelopedNames),
  };
};
