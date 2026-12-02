import type { Result } from '@floway-dev/pipeline';
import type { ProtocolDecodeError } from '@floway-dev/protocols/common';
import type { OpenAIResponsesOutputItemEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_MAX_UPSTREAM_BODY_BYTES } from '@floway-dev/upstream';

export const CHATGPT_RESPONSES_OUTPUT_MAX_BYTES = DEFAULT_MAX_UPSTREAM_BODY_BYTES;

export interface RestoreChatGPTResponsesOutputOptions {
  readonly maxBytes?: number;
}

const decodeFailure = (message: string): Result<never, ProtocolDecodeError> => ({
  ok: false,
  error: {
    kind: 'protocol',
    cause: new Error(message),
  },
});

// Cheap structural byte accounting without per-event JSON.stringify. Uses UTF-16
// string code-unit bytes plus fixed per-node overhead and stops as soon as the
// remaining budget is exceeded.
const estimateValueBytes = (value: unknown, budget: number): number => {
  if (budget < 0) return 0;
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
  case 'string':
    return value.length * 2;
  case 'number':
  case 'boolean':
    return 8;
  case 'object': {
    if (Array.isArray(value)) {
      let bytes = 16;
      for (const entry of value) {
        bytes += 8 + estimateValueBytes(entry, budget - bytes);
        if (bytes > budget) return bytes;
      }
      return bytes;
    }
    let bytes = 16;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      bytes += key.length * 2 + 16 + estimateValueBytes(entry, budget - bytes);
      if (bytes > budget) return bytes;
    }
    return bytes;
  }
  default:
    return 8;
  }
};

export interface ChatGPTResponsesOutputRestorer {
  readonly push: (event: OpenAIResponsesStreamEventEx) => Result<OpenAIResponsesStreamEventEx, ProtocolDecodeError>;
}

// Codex can close messages and native compaction items but omit them from its
// terminal snapshot. Its CLI consumes output_item.done independently of that
// snapshot. Recover omissions using the stream's output_index, matching
// snapshot items by ID rather than treating a shortened array's positions as
// indices. OpenResponses specifies both representations, without prescribing
// precedence when they disagree.
// https://github.com/openai/codex/blob/0a2eb4696c/codex-rs/codex-api/src/sse/responses.rs#L357-L362
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2864-L2889
export const createChatGPTResponsesOutputRestorer = (
  options?: RestoreChatGPTResponsesOutputOptions,
): ChatGPTResponsesOutputRestorer => {
  const maxBytes = options?.maxBytes ?? CHATGPT_RESPONSES_OUTPUT_MAX_BYTES;
  const closedItems = new Map<number, OpenAIResponsesOutputItemEx>();
  const closedItemSizes = new Map<number, number>();
  const itemIndices = new Map<string, number>();
  const indexedIds = new Map<number, string>();
  let bufferedBytes = 0;

  return {
    push: (event: OpenAIResponsesStreamEventEx): Result<OpenAIResponsesStreamEventEx, ProtocolDecodeError> => {
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        if (event.item.id != null) {
          const previousIndex = itemIndices.get(event.item.id);
          if (previousIndex !== undefined && previousIndex !== event.output_index) {
            return decodeFailure(`ChatGPT output item ${event.item.id} has conflicting output_index values ${previousIndex} and ${event.output_index}`);
          }
          const previousId = indexedIds.get(event.output_index);
          if (previousId !== undefined && previousId !== event.item.id) {
            return decodeFailure(`ChatGPT output_index ${event.output_index} has conflicting item IDs ${previousId} and ${event.item.id}`);
          }
          if (previousIndex === undefined) {
            bufferedBytes += event.item.id.length * 2 + 32;
            if (bufferedBytes > maxBytes) {
              return decodeFailure(`ChatGPT responses output buffer exceeded ${maxBytes} bytes`);
            }
            itemIndices.set(event.item.id, event.output_index);
            indexedIds.set(event.output_index, event.item.id);
          }
        }
      }

      if (event.type === 'response.output_item.done') {
        const previousSize = closedItemSizes.get(event.output_index) ?? 0;
        const nextSize = estimateValueBytes(event.item, maxBytes - (bufferedBytes - previousSize));
        const nextTotal = bufferedBytes - previousSize + nextSize;
        if (nextTotal > maxBytes) {
          return decodeFailure(`ChatGPT responses output buffer exceeded ${maxBytes} bytes`);
        }
        bufferedBytes = nextTotal;
        closedItems.set(event.output_index, event.item);
        closedItemSizes.set(event.output_index, nextSize);
      }

      if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
        const stated = event.response.output;
        const omitted = [...closedItems].some(([outputIndex, item]) => (
          item.id == null
            ? stated[outputIndex]?.id != null || stated[outputIndex]?.type !== item.type
            : !stated.some(candidate => candidate.id === item.id)
        ));
        if (omitted) {
          const indexedOutput = new Map(closedItems);
          const statedIndices = new Set<number>();
          for (const item of stated) {
            const outputIndex = item.id == null ? undefined : itemIndices.get(item.id);
            if (outputIndex === undefined) {
              return decodeFailure(`ChatGPT terminal output item ${item.id ?? item.type} has no observed output_index; cannot restore omitted output`);
            }
            if (statedIndices.has(outputIndex)) {
              return decodeFailure(`ChatGPT terminal output repeats output_index ${outputIndex}`);
            }
            statedIndices.add(outputIndex);
            indexedOutput.set(outputIndex, item);
          }
          const sorted = [...indexedOutput].sort(([left], [right]) => left - right);
          const output: OpenAIResponsesOutputItemEx[] = [];
          for (let index = 0; index < sorted.length; index++) {
            const [outputIndex, item] = sorted[index]!;
            if (outputIndex !== index) {
              return decodeFailure(`ChatGPT terminal output is missing output_index ${index}`);
            }
            output.push(item);
          }
          return { ok: true, value: { ...event, response: { ...event.response, output } } };
        }
      }

      return { ok: true, value: event };
    },
  };
};
