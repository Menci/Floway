import type { Result } from '@floway-dev/pipeline';
import { isRawNumber, type ProtocolDecodeError } from '@floway-dev/protocols/common';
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

const formatItemId = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (isRawNumber(value)) return value.rawJSON;
  if (
    typeof value === 'number'
    || typeof value === 'boolean'
    || typeof value === 'bigint'
    || value === null
    || value === undefined
  ) {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized === 'string') return serialized;
  } catch {
    // Fall back to Object.prototype.toString for non-JSON-serializable values.
  }
  return Object.prototype.toString.call(value);
};

// Iterative structural byte accounting with O(1) JS call stack depth and no
// per-event JSON.stringify. Uses UTF-16 string code-unit bytes plus fixed
// per-node overhead and returns early as soon as the budget is exceeded.
const estimateValueBytes = (value: unknown, budget: number): number => {
  if (budget < 0) return 0;
  let bytes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) {
      bytes += 4;
    } else {
      switch (typeof current) {
      case 'string':
        bytes += Math.max(4, current.length * 2);
        break;
      case 'number':
      case 'boolean':
        bytes += 8;
        break;
      case 'object': {
        if (isRawNumber(current)) {
          bytes += Math.max(8, current.rawJSON.length * 2);
        } else if (Array.isArray(current)) {
          bytes += 16;
          for (let index = current.length - 1; index >= 0; index -= 1) {
            bytes += 8;
            if (bytes > budget) return bytes;
            stack.push(current[index]);
          }
        } else {
          bytes += 16;
          const entries = Object.entries(current as Record<string, unknown>);
          for (let index = entries.length - 1; index >= 0; index -= 1) {
            const [key, entry] = entries[index]!;
            bytes += key.length * 2 + 16;
            if (bytes > budget) return bytes;
            stack.push(entry);
          }
        }
        break;
      }
      default:
        bytes += 8;
        break;
      }
    }
    if (bytes > budget) return bytes;
  }
  return bytes;
};

// Always yields a finite positive byte count even when an untrusted upstream
// sends a non-string `item.id`, preventing `NaN` from poisoning the budget.
const estimateItemIdBytes = (id: unknown, budget: number): number =>
  (typeof id === 'string' ? id.length * 2 : estimateValueBytes(id, budget)) + 32;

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
  const itemIndices = new Map<unknown, number>();
  const indexedIds = new Map<number, unknown>();
  let bufferedBytes = 0;

  return {
    push: (event: OpenAIResponsesStreamEventEx): Result<OpenAIResponsesStreamEventEx, ProtocolDecodeError> => {
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        const itemId: unknown = event.item != null ? event.item.id : undefined;
        if (itemId != null) {
          const previousIndex = itemIndices.get(itemId);
          if (previousIndex !== undefined && previousIndex !== event.output_index) {
            return decodeFailure(`ChatGPT output item ${formatItemId(itemId)} has conflicting output_index values ${previousIndex} and ${event.output_index}`);
          }
          const previousId = indexedIds.get(event.output_index);
          if (previousId !== undefined && previousId !== itemId) {
            return decodeFailure(`ChatGPT output_index ${event.output_index} has conflicting item IDs ${formatItemId(previousId)} and ${formatItemId(itemId)}`);
          }
          if (previousIndex === undefined) {
            const idBytes = estimateItemIdBytes(itemId, maxBytes - bufferedBytes);
            if (bufferedBytes + idBytes > maxBytes) {
              return decodeFailure(`ChatGPT responses output buffer exceeded ${maxBytes} bytes`);
            }
            bufferedBytes += idBytes;
            itemIndices.set(itemId, event.output_index);
            indexedIds.set(event.output_index, itemId);
          }
        }
      }

      if (event.type === 'response.output_item.done') {
        const previousSize = closedItemSizes.get(event.output_index) ?? 0;
        const baseBytes = bufferedBytes - previousSize;
        const nextSize = estimateValueBytes(event.item, maxBytes - baseBytes);
        const nextTotal = baseBytes + nextSize;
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
              return decodeFailure(`ChatGPT terminal output item ${formatItemId(item.id ?? item.type)} has no observed output_index; cannot restore omitted output`);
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
