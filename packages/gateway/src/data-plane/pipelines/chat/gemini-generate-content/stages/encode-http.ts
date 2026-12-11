import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  createEncodeDualModeChatHttpStage,
  type StreamCollector,
} from '../../common/index.ts';
import {
  internalGeminiGenerateContentErrorPayload,
  renderGeminiGenerateContentError,
} from '../lib/encode-http.ts';
import { ok } from '@floway-dev/pipeline';
import {
  eventFrame,
  sseRawFrame,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentProtocolFrameToSSEFrame,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { HttpResponseHead } from '@floway-dev/upstream';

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
  const payload = internalGeminiGenerateContentErrorPayload(500, toInternalDebugError(error));
  const frame = eventFrame<GeminiGenerateContentStreamEvent>(payload);
  dump?.frame(frame);
  return geminiGenerateContentProtocolFrameToSSEFrame(frame)!;
};

const createGeminiGenerateContentCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<GeminiGenerateContentStreamEvent, GeminiGenerateContentResult> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let errorEvent: GeminiGenerateContentErrorResponse | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorEvent !== null) return { kind: 'continue' };
      if (isGeminiGenerateContentErrorEvent(event)) {
        errorEvent = event;
        return { kind: 'continue' };
      }
      accumulator.accept(event);
      return { kind: 'continue' };
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.status}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return {
          kind: 'error',
          error: renderGeminiGenerateContentError(
            ok({ status: googleRpcHttpStatusCode(errorEvent.error.code), headers: head.headers }),
            { kind: 'protocol', error: errorEvent },
          ),
        };
      }
      return { kind: 'done', value: accumulator.result() };
    },
  };
};

export const encodeGeminiGenerateContentHttpStage = createEncodeDualModeChatHttpStage('geminiGenerateContent', {
  name: 'gateway:gemini-generate-content:encode-http',
  renderError: renderGeminiGenerateContentError,
  createCollector: createGeminiGenerateContentCollector,
  renderStreamError: cause => renderGeminiGenerateContentError(
    ok({ status: 502, headers: [] }),
    { kind: 'protocol', error: internalGeminiGenerateContentErrorPayload(502, toInternalDebugError(cause)) },
  ),
  createSseHandlers: () => ({
    keepAliveFrame: KEEP_ALIVE_FRAME,
    panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
    onEvent: (event, producer) => {
      const frame = eventFrame(event);
      producer.services.dump?.frame(frame);
      if (isGeminiGenerateContentErrorEvent(event)) {
        producer.services.dump?.failed('Upstream SSE reported an error');
      }
      const sse = geminiGenerateContentProtocolFrameToSSEFrame(frame);
      return sse === null ? [] : [sse];
    },
    onStreamError: (streamError, producer) => [encodeGeminiSseFailure(streamError, producer.services.dump)],
    onPanic: (panic, producer) => [encodeGeminiSseFailure(panic, producer.services.dump)],
  }),
});
