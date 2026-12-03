import { isGeminiGenerateContentErrorResponse } from '../../../common/lib/error-envelope.ts';
import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import { createGeminiGenerateContentCompletenessValidator } from '../../common/lib/stream-completeness.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { StreamCursor } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  isGeminiGenerateContentTerminalEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';

export type GeminiGenerateContentCollectOutcome =
  | { readonly kind: 'ok'; readonly value: GeminiGenerateContentResult }
  | { readonly kind: 'rpc-error'; readonly body: GeminiGenerateContentErrorResponse; readonly cause: unknown }
  | { readonly kind: 'stream-error'; readonly cause: unknown }
  | { readonly kind: 'overflow'; readonly maxBytes: number };

export const collectGeminiGenerateContentStream = async (
  cursor: StreamCursor<GeminiGenerateContentStreamEvent, ProtocolStreamError<HttpStreamError>>,
  maxBytes: number = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
): Promise<GeminiGenerateContentCollectOutcome> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  const completeness = createGeminiGenerateContentCompletenessValidator();
  let accumulatedBytes = 0;
  let stoppedEarly = false;

  try {
    for await (const item of cursor) {
      if (!item.ok) {
        const err = item.error;
        if (err.kind === 'protocol' && isGeminiGenerateContentErrorResponse(err.event)) {
          return { kind: 'rpc-error', body: err.event, cause: err.cause };
        }
        return { kind: 'stream-error', cause: err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message)) };
      }

      const event = item.value;
      if ('error' in event) {
        stoppedEarly = true;
        return {
          kind: 'rpc-error',
          body: event,
          cause: new Error(`${event.error.status}: ${event.error.message}`, { cause: event }),
        };
      }

      accumulatedBytes += estimateJsonValueBytes(event, maxBytes - accumulatedBytes + 1);
      if (accumulatedBytes > maxBytes) {
        stoppedEarly = true;
        return { kind: 'overflow', maxBytes };
      }

      completeness.observe(event);
      accumulator.accept(event);
      if (isGeminiGenerateContentTerminalEvent(event)) {
        stoppedEarly = true;
        break;
      }
    }
  } finally {
    if (stoppedEarly) {
      cursor.discard();
    }
  }

  if (!completeness.isComplete()) {
    return { kind: 'stream-error', cause: new Error(completeness.incompleteMessage) };
  }

  try {
    return { kind: 'ok', value: accumulator.result() };
  } catch (error) {
    return { kind: 'stream-error', cause: error };
  }
};
