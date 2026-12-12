import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import { internalGeminiGenerateContentErrorPayload } from '../lib/encode-http.ts';
import { ok } from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { HttpResponseHead } from '@floway-dev/upstream';

const createGeminiGenerateContentCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<GeminiGenerateContentStreamEvent, GeminiGenerateContentResult> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let errorEvent: GeminiGenerateContentErrorResponse | null = null;

  return {
    push: event => {
      dump?.frame(eventFrame(event));
      if (errorEvent !== null) return;
      if (isGeminiGenerateContentErrorEvent(event)) {
        errorEvent = event;
        return;
      }
      accumulator.accept(event);
    },
    finish: () => {
      if (errorEvent !== null) {
        const cause = new Error(`${errorEvent.error.status}: ${errorEvent.error.message}`, { cause: errorEvent });
        dump?.failed(cause);
        return protocolError(
          googleRpcHttpStatusCode(errorEvent.error.code),
          errorEvent,
          head.headers,
        );
      }
      return ok(accumulator.result());
    },
  };
};

export const collectGeminiGenerateContentStreamStage = createCollectStreamStage('geminiGenerateContent', {
  name: 'gateway:gemini-generate-content:collect-stream',
  createCollector: createGeminiGenerateContentCollector,
  renderStreamError: cause => protocolError(
    502,
    internalGeminiGenerateContentErrorPayload(502, toInternalDebugError(cause)),
  ),
});
