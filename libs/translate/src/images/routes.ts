import type { TranslateInputError, TranslateTrip } from '../types.ts';
import {
  captureImageInputError,
  composeImageErrorTranslator,
  type CanonicalImageRequest,
  type CanonicalInlineImage,
  type ImageOperation,
} from './canonical.ts';
import {
  assertGeminiGenerateContentImageRequestCompatible,
  readGeminiGenerateContentImageError,
  readGeminiGenerateContentImageEvents,
  readGeminiGenerateContentImageRequest,
  writeGeminiGenerateContentImageError,
  writeGeminiGenerateContentImageEvents,
  writeGeminiGenerateContentImagePayload,
  type ParsedGeminiGenerateContentImageRequest,
} from './protocols/gemini-generate-content.ts';
import {
  readOpenAIImagesEditsRequest,
  readOpenAIImagesError,
  readOpenAIImagesEvents,
  readOpenAIImagesGenerationsRequest,
  writeOpenAIImagesEditsRequest,
  writeOpenAIImagesError,
  writeOpenAIImagesEvents,
  writeOpenAIImagesGenerationsPayload,
  type ParsedOpenAIImagesRequest,
} from './protocols/openai-images.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { UploadedFile } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamEvent,
} from '@floway-dev/protocols/openai-images';

const geminiToOpenAIError = composeImageErrorTranslator(
  readGeminiGenerateContentImageError,
  writeOpenAIImagesError,
);

const openAIToGeminiError = composeImageErrorTranslator(
  readOpenAIImagesError,
  writeGeminiGenerateContentImageError,
);

export const parseGeminiGenerateContentImageRequest = (
  payload: GeminiGenerateContentPayload<TextValue>,
): { readonly type: 'ok'; readonly value: ParsedGeminiGenerateContentImageRequest } | TranslateInputError =>
  captureImageInputError(() => readGeminiGenerateContentImageRequest(payload));

export const parseOpenAIImagesEditsForGeminiGenerateContent = (
  request: OpenAIImagesEditsRequest,
): { readonly type: 'ok'; readonly value: ParsedOpenAIImagesRequest } | TranslateInputError =>
  captureImageInputError(() => {
    const parsed = readOpenAIImagesEditsRequest(request);
    assertGeminiGenerateContentImageRequestCompatible(parsed.request);
    return parsed;
  });

const viaGemini = (
  operation: ImageOperation,
  read: () => ParsedOpenAIImagesRequest,
  images: readonly CanonicalInlineImage[],
  options?: { readonly created?: number },
): TranslateTrip<
  GeminiGenerateContentPayload<TextValue>,
  OpenAIImagesStreamEvent,
  GeminiGenerateContentStreamEvent
> | TranslateInputError => {
  const built = captureImageInputError(() => {
    const { request, prompt, echo } = read();
    return { target: writeGeminiGenerateContentImagePayload(request, prompt, images), echo };
  });
  if (built.type === 'input-error') return built;
  const { target, echo } = built.value;
  const created = options?.created;
  return {
    type: 'trip',
    target,
    error: geminiToOpenAIError,
    events: frames => writeOpenAIImagesEvents(
      readGeminiGenerateContentImageEvents(frames),
      { operation, echo, ...(created === undefined ? {} : { created }) },
    ),
  };
};

export const routeOpenAIImagesGenerationsViaGeminiGenerateContent = (
  payload: OpenAIImagesGenerationsPayload,
  options?: { readonly created?: number },
) => viaGemini('generate', () => readOpenAIImagesGenerationsRequest(payload), [], options);

export const routeOpenAIImagesEditsViaGeminiGenerateContent = (
  parsed: ParsedOpenAIImagesRequest,
  resolvedImages: readonly CanonicalInlineImage[],
  options?: { readonly created?: number },
) => viaGemini('edit', () => parsed, resolvedImages, options);

const viaOpenAI = <Target>(
  target: Target,
  modelVersion: string,
): TranslateTrip<Target, GeminiGenerateContentStreamEvent, OpenAIImagesStreamEvent> => ({
  type: 'trip',
  target,
  error: openAIToGeminiError,
  events: frames => writeGeminiGenerateContentImageEvents(readOpenAIImagesEvents(frames), { modelVersion }),
});

export const routeCanonicalImageViaOpenAIImagesGenerations = (
  request: CanonicalImageRequest,
  prompt: string,
  options: { readonly modelVersion: string },
) => viaOpenAI(writeOpenAIImagesGenerationsPayload(request, prompt), options.modelVersion);

export const routeCanonicalImageViaOpenAIImagesEdits = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
  options: { readonly modelVersion: string },
) => viaOpenAI(writeOpenAIImagesEditsRequest(request, prompt, uploadedImages), options.modelVersion);
