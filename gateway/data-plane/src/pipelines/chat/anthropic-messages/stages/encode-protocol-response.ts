import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createEncodeInboundProtocolResponseStage,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  internalAnthropicMessagesErrorPayload,
  wrapNonJsonAnthropicMessagesError,
} from '../lib/errors.ts';
import {
  anthropicMessagesProtocolFrameToSSEFrame,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import {
  eventFrame,
  sseFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';

const KEEP_ALIVE_FRAME: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

// Anthropic's SSE error body uses its Messages API error types.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
const encodeAnthropicSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = internalAnthropicMessagesErrorPayload(toInternalDebugError(error));
  const event = { ...payload, error: { ...payload.error, type: 'api_error' } };
  dump?.frame(eventFrame(event));
  return sseFrame(JSON.stringify(event), 'error');
};

export const encodeAnthropicMessagesResponseStage = createEncodeInboundProtocolResponseStage({
  name: 'gateway:anthropic-messages:encode-protocol-response',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
  stream: {
    kind: 'sse',
    keepAliveFrame: KEEP_ALIVE_FRAME,
    createHandlers: () => ({
      panicLogMessage: 'Mid-stream panic while encoding Anthropic Messages SSE response',
      onEvent: (event: AnthropicMessagesStreamEventEx, producer) => {
        const frame = eventFrame(event);
        producer.services.dump?.frame(frame);
        if (event.type === 'error') {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        const sse = anthropicMessagesProtocolFrameToSSEFrame(frame);
        return sse === null ? [] : [sse];
      },
      onError: (error, producer) => [encodeAnthropicSseFailure(error, producer.services.dump)],
    }),
  },
});
