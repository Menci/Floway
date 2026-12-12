import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createEncodeDualModeHttpStage,
  jsonRenderedHttpError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import {
  ANTHROPIC_SSE_KEEP_ALIVE_FRAME,
  anthropicMessagesErrorHttpStatus,
  encodeAnthropicSseFailure,
  internalAnthropicMessagesErrorPayload,
  wrapNonJsonAnthropicMessagesError,
} from '../lib/encode-http.ts';
import { err, ok } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
  type AnthropicMessagesErrorEventEx,
  type AnthropicMessagesResult,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { eventFrame } from '@floway-dev/protocols/common';
import type { HttpResponseHead } from '@floway-dev/upstream';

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
      if (sawTerminal) return;
      if (event.type === 'error') {
        sawTerminal = true;
        errorEvent = event;
        return;
      }
      accumulator.accept(event);
      if (event.type === 'message_stop') sawTerminal = true;
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.type}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return err(jsonRenderedHttpError(
          anthropicMessagesErrorHttpStatus(errorEvent),
          errorEvent,
          head.headers,
        ));
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return err(jsonRenderedHttpError(
          502,
          internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)),
        ));
      }
      return ok(accumulator.result());
    },
  };
};

export const encodeAnthropicMessagesHttpStage = createEncodeDualModeHttpStage('anthropicMessages', {
  name: 'gateway:anthropic-messages:encode-http',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
  createCollector: createAnthropicMessagesCollector,
  renderStreamError: cause => jsonRenderedHttpError(
    502,
    internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)),
  ),
  createSseHandlers: () => ({
    keepAliveFrame: ANTHROPIC_SSE_KEEP_ALIVE_FRAME,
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
    onStreamError: (streamError, producer) => [encodeAnthropicSseFailure(streamError, producer.services.dump)],
    onPanic: (panic, producer) => [encodeAnthropicSseFailure(panic, producer.services.dump)],
  }),
});
