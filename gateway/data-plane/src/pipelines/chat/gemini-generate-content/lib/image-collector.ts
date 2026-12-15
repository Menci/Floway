import type {
  ImageStreamCollector,
  ImageStreamCollectorOutcome,
} from '../../../image/common/index.ts';
import {
  createGeminiGenerateContentEventAccumulator,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { canonicalImageResponseFromGeminiGenerateContent } from '@floway-dev/translate/images';

export const createGeminiImageStreamCollector = (): ImageStreamCollector<GeminiGenerateContentStreamEvent> => {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  let inBandError: GeminiGenerateContentErrorResponse | null = null;

  return {
    accept: event => {
      if (isGeminiGenerateContentErrorEvent(event)) {
        inBandError = event;
        return;
      }
      accumulator.accept(event);
    },
    finish: (): ImageStreamCollectorOutcome => {
      if (inBandError !== null) {
        return {
          kind: 'in-band-error',
          error: {
            status: googleRpcHttpStatusCode(inBandError.error.code),
            message: inBandError.error.message,
            rawPayload: inBandError,
          },
        };
      }
      const canonical = canonicalImageResponseFromGeminiGenerateContent(accumulator.result());
      if (!canonical.ok) {
        return { kind: 'empty', message: canonical.message };
      }
      return { kind: 'ok', response: canonical.value };
    },
  };
};
