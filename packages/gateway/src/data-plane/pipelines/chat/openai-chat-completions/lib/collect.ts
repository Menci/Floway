import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { StreamCursor } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  openaiChatCompletionsErrorPayloadMessage,
  type OpenAIChatCompletionsResultEx,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';

export const isOpenAIChatCompletionsErrorEvent = (event: JsonObject): boolean =>
  openaiChatCompletionsErrorPayloadMessage(event) !== null
  || isJsonObject(event.error)
  || event.type === 'error';

export type OpenAIChatCompletionsCollectOutcome =
  | { readonly kind: 'ok'; readonly value: OpenAIChatCompletionsResultEx }
  | { readonly kind: 'wire-error'; readonly body: JsonObject; readonly cause: unknown }
  | { readonly kind: 'stream-error'; readonly cause: unknown }
  | { readonly kind: 'overflow'; readonly maxBytes: number };

export const collectOpenAIChatCompletionsStream = async (
  cursor: StreamCursor<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>,
  maxBytes: number = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
): Promise<OpenAIChatCompletionsCollectOutcome> => {
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  let accumulatedBytes = 0;
  let stoppedEarly = false;

  try {
    for await (const item of cursor) {
      if (!item.ok) {
        const err = item.error;
        if (err.kind === 'protocol' && err.event !== undefined && isOpenAIChatCompletionsErrorEvent(err.event)) {
          return { kind: 'wire-error', body: err.event, cause: err.cause };
        }
        return { kind: 'stream-error', cause: err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message)) };
      }

      const event = item.value;
      const errorMessage = openaiChatCompletionsErrorPayloadMessage(event);
      if (errorMessage !== null) {
        stoppedEarly = true;
        return {
          kind: 'wire-error',
          body: event as unknown as JsonObject,
          cause: new Error(`Upstream OpenAI Chat Completions SSE error: ${errorMessage}`),
        };
      }

      accumulatedBytes += estimateJsonValueBytes(event, maxBytes - accumulatedBytes + 1);
      if (accumulatedBytes > maxBytes) {
        stoppedEarly = true;
        return { kind: 'overflow', maxBytes };
      }

      accumulator.accept(event);
    }
  } finally {
    if (stoppedEarly) {
      cursor.discard();
    }
  }

  try {
    return { kind: 'ok', value: accumulator.result() };
  } catch (error) {
    return { kind: 'stream-error', cause: error };
  }
};
