import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  createEncodeDualModeChatHttpStage,
  type StreamCollector,
} from '../../common/index.ts';
import {
  anthropicMessagesErrorHttpStatus,
  internalAnthropicMessagesErrorPayload,
  renderAnthropicMessagesError,
} from '../lib/encode-http.ts';
import { ok } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
  type AnthropicMessagesErrorEventEx,
  type AnthropicMessagesResult,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { HttpResponseHead } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

// Anthropic's SSE error body uses its Messages API error types.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
const encodeAnthropicSseFailure = (
  error: unknown,
  recordFrame?: (frame: ReturnType<typeof eventFrame>) => void,
): SseWritableFrame => {
  const payload = internalAnthropicMessagesErrorPayload(toInternalDebugError(error));
  const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
  recordFrame?.(eventFrame(event));
  return sseFrame(JSON.stringify(event), 'error');
};

const createAnthropicMessagesCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<AnthropicMessagesStreamEventEx, AnthropicMessagesResult> => {
  const accumulator = createAnthropicMessagesEventAccumulator();
  let sawTerminal = false;
  let errorEvent: AnthropicMessagesErrorEventEx | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (sawTerminal) return { kind: 'continue' };
      if (event.type === 'error') {
        sawTerminal = true;
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      if (event.type === 'message_stop') sawTerminal = true;
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.type}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: renderAnthropicMessagesError(
            ok({ status: anthropicMessagesErrorHttpStatus(errorEvent), headers: head.headers }),
            { kind: 'protocol', error: errorEvent },
          ),
        };
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return {
          kind: 'error',
          error: renderAnthropicMessagesError(
            ok({ status: 502, headers: [] }),
            { kind: 'protocol', error: internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)) },
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeAnthropicMessagesHttpStage = createEncodeDualModeChatHttpStage('anthropicMessages', {
  name: 'gateway:anthropic-messages:encode-http',
  renderError: renderAnthropicMessagesError,
  createCollector: createAnthropicMessagesCollector,
  renderStreamError: cause => renderAnthropicMessagesError(
    ok({ status: 502, headers: [] }),
    { kind: 'protocol', error: internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)) },
  ),
  createSseHandlers: () => ({
    keepAliveFrame: KEEP_ALIVE_FRAME,
    panicLogMessage: 'Mid-stream panic while encoding Anthropic Messages SSE response',
    onEvent: (event, producer) => {
      const frame = eventFrame(event);
      producer.services.dump?.frame(frame);
      if (event.type === 'error') {
        producer.services.dump?.failed('Upstream SSE reported an error');
      }
      const sse = anthropicMessagesProtocolFrameToSSEFrame(frame);
      return sse === null ? [] : [sse];
    },
    onStreamError: (streamError, producer) => [
      encodeAnthropicSseFailure(streamError, frame => producer.services.dump?.frame(frame)),
    ],
    onPanic: (panic, producer) => [
      encodeAnthropicSseFailure(panic, frame => producer.services.dump?.frame(frame)),
    ],
  }),
});
