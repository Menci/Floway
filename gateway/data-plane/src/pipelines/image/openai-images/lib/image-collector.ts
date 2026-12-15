import type {
  ImageStreamCollector,
  ImageStreamCollectorOutcome,
} from '../../common/index.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesStreamItem,
  type OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';
import { canonicalImageResponseFromOpenAIImages } from '@floway-dev/translate/images';

export const createOpenAIImagesStreamCollector = (): ImageStreamCollector<OpenAIImagesStreamItem> => {
  let finalB64: string | undefined;
  let outputFormat: string | undefined;
  let usage: OpenAIImagesUsageEx | undefined;
  let errorPayload: { readonly message: string; readonly raw: unknown } | null = null;

  return {
    accept: ({ event }) => {
      if (isOpenAIImagesCompletedEvent(event)) {
        if (typeof event.b64_json === 'string') finalB64 = event.b64_json;
        if (typeof event.output_format === 'string') outputFormat = event.output_format;
        if (isJsonObject(event.usage)) usage = event.usage as OpenAIImagesUsageEx;
      } else if (isOpenAIImagesErrorEvent(event)) {
        const errObj = isJsonObject(event.error) ? event.error : undefined;
        const message = typeof errObj?.message === 'string'
          ? errObj.message
          : 'Image generation upstream stream reported an error.';
        errorPayload = { message, raw: event };
      }
    },
    finish: (): ImageStreamCollectorOutcome => {
      if (errorPayload !== null) {
        return {
          kind: 'in-band-error',
          error: {
            status: 502,
            message: errorPayload.message,
            rawPayload: errorPayload.raw,
          },
        };
      }
      if (finalB64 === undefined) {
        return {
          kind: 'empty',
          message: 'Image upstream stream ended without a completed image.',
        };
      }
      const canonical = canonicalImageResponseFromOpenAIImages({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: finalB64 }],
        ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
        ...(usage !== undefined ? { usage } : {}),
      });
      if (!canonical.ok) {
        return { kind: 'empty', message: canonical.message };
      }
      return { kind: 'ok', response: canonical.value };
    },
  };
};
