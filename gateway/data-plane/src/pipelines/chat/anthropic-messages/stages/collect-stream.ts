import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import {
  anthropicMessagesErrorHttpStatus,
  internalAnthropicMessagesErrorPayload,
} from '../lib/encode-http.ts';
import { ok } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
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
        return protocolError(
          anthropicMessagesErrorHttpStatus(errorEvent),
          errorEvent,
          head.headers,
        );
      }
      if (!sawTerminal) {
        const missingError = new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
        dump?.failed(missingError);
        return protocolError(
          502,
          internalAnthropicMessagesErrorPayload(toInternalDebugError(missingError)),
        );
      }
      return ok(accumulator.result());
    },
  };
};

export const collectAnthropicMessagesStreamStage = createCollectStreamStage('anthropicMessages', {
  name: 'gateway:anthropic-messages:collect-stream',
  createCollector: createAnthropicMessagesCollector,
  renderStreamError: cause => protocolError(
    502,
    internalAnthropicMessagesErrorPayload(toInternalDebugError(cause)),
  ),
});
