import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createEncodeInboundProtocolResponseStage,
  type GatewayServices,
} from '../../../common/index.ts';
import { internalGeminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { renderGeminiGenerateContentError } from '../lib/errors.ts';
import {
  eventFrame,
  sseRawFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentProtocolFrameToSSEFrame,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';

// GenerateContent defines no keep-alive event, and Google's Go SDK rejects
// SSE comments: every `\n\n`-delimited block must start with `data:`, except
// an empty one, which it skips.
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
// https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
const KEEP_ALIVE_FRAME: SseWritableFrame = sseRawFrame('\n\n');

const encodeGeminiSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const payload = internalGeminiRpcErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

export const encodeGeminiGenerateContentResponseStage = createEncodeInboundProtocolResponseStage({
  name: 'gateway:gemini-generate-content:encode-protocol-response',
  renderError: renderGeminiGenerateContentError,
  stream: {
    kind: 'sse',
    keepAliveFrame: KEEP_ALIVE_FRAME,
    createHandlers: () => ({
      panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
      onEvent: (event: GeminiGenerateContentStreamEvent, producer) => {
        const frame = eventFrame(event);
        producer.services.dump?.frame(frame);
        if (isGeminiGenerateContentErrorEvent(event)) {
          producer.services.dump?.failed('Upstream SSE reported an error');
        }
        const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
        return sse === null ? [] : [sse];
      },
      onError: (error, producer) => [encodeGeminiSseFailure(error, producer.services.dump)],
    }),
  },
});
