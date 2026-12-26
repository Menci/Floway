import { readSafeJsonInteger } from '@floway-dev/json-shared';
import type { OpenAIResponsesOutputItemEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

// Codex can close messages and native compaction items but omit them from its
// terminal snapshot. Its CLI consumes output_item.done independently of that
// snapshot. Recover omissions using the stream's output_index, matching
// snapshot items by ID rather than treating a shortened array's positions as
// indices. OpenResponses specifies both representations, without prescribing
// precedence when they disagree.
// https://github.com/openai/codex/blob/0a2eb4696c/codex-rs/codex-api/src/sse/responses.rs#L357-L362
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2864-L2889
export const createChatGPTResponsesOutputRestorer = (): ((
  event: OpenAIResponsesStreamEventEx,
) => OpenAIResponsesStreamEventEx) => {
  const closedItems = new Map<number, OpenAIResponsesOutputItemEx>();
  const itemIndices = new Map<string, number>();
  const indexedIds = new Map<number, string>();

  return event => {
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const outputIndex = readSafeJsonInteger(event.output_index);
      if (outputIndex === undefined || outputIndex < 0) {
        throw new RangeError(`Invalid ChatGPT output_index: ${String(event.output_index)}`);
      }
      if (event.item.id != null) {
        const previousIndex = itemIndices.get(event.item.id);
        if (previousIndex !== undefined && previousIndex !== outputIndex) {
          throw new TypeError(`ChatGPT output item ${event.item.id} has conflicting output_index values ${previousIndex} and ${outputIndex}`);
        }
        const previousId = indexedIds.get(outputIndex);
        if (previousId !== undefined && previousId !== event.item.id) {
          throw new TypeError(`ChatGPT output_index ${outputIndex} has conflicting item IDs ${previousId} and ${event.item.id}`);
        }
        itemIndices.set(event.item.id, outputIndex);
        indexedIds.set(outputIndex, event.item.id);
      }
      if (event.type === 'response.output_item.done') {
        closedItems.set(outputIndex, event.item);
      }
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') {
      const stated = event.response.output;
      const omitted = [...closedItems].some(([outputIndex, closed]) => closed.id == null
        ? stated[outputIndex]?.id != null || stated[outputIndex]?.type !== closed.type
        : !stated.some(candidate => candidate.id === closed.id));
      if (omitted) {
        const indexedOutput = new Map(closedItems);
        const statedIndices = new Set<number>();
        for (const statedItem of stated) {
          const outputIndex = statedItem.id == null ? undefined : itemIndices.get(statedItem.id);
          if (outputIndex === undefined) {
            throw new TypeError(`ChatGPT terminal output item ${statedItem.id ?? statedItem.type} has no observed output_index; cannot restore omitted output`);
          }
          if (statedIndices.has(outputIndex)) throw new TypeError(`ChatGPT terminal output repeats output_index ${outputIndex}`);
          statedIndices.add(outputIndex);
          indexedOutput.set(outputIndex, statedItem);
        }
        const output = [...indexedOutput].sort(([left], [right]) => left - right).map(([outputIndex, restored], index) => {
          if (outputIndex !== index) throw new TypeError(`ChatGPT terminal output is missing output_index ${index}`);
          return restored;
        });
        return { ...event, response: { ...event.response, output } };
      }
    }
    return event;
  };
};
