import type { TranslateInputError, TranslateTrip } from '../types.ts';
import {
  captureImageInputError,
  composeImageErrorTranslator,
  type CanonicalImageRequest,
  type CanonicalInlineImage,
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
} from './protocols/openai-images.ts';
import type { TextValue, UploadedFile } from '@floway-dev/protocols/common';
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

export const preflightOpenAIImagesEditsForGeminiGenerateContent = (
  request: OpenAIImagesEditsRequest,
): TranslateInputError | null => {
  const checked = captureImageInputError(() => {
    const parsed = readOpenAIImagesEditsRequest(request);
    assertGeminiGenerateContentImageRequestCompatible(parsed.request);
    return parsed;
  });
  return checked.type === 'input-error' ? checked : null;
};

export const routeOpenAIImagesGenerationsViaGeminiGenerateContent = (
  payload: OpenAIImagesGenerationsPayload,
  options?: { readonly created?: number },
): TranslateTrip<
  GeminiGenerateContentPayload<TextValue>,
  OpenAIImagesStreamEvent,
  GeminiGenerateContentStreamEvent
> | TranslateInputError => {
  const built = captureImageInputError(() => {
    const parsed = readOpenAIImagesGenerationsRequest(payload);
    const target = writeGeminiGenerateContentImagePayload(parsed.request, parsed.prompt, []);
    return { target, echo: parsed.echo };
  });
  if (built.type === 'input-error') return built;
  const { target, echo } = built.value;
  return {
    type: 'trip',
    target,
    error: geminiToOpenAIError,
    events: frames => writeOpenAIImagesEvents(
      readGeminiGenerateContentImageEvents(frames),
      {
        operation: 'generate',
        echo,
        ...(options?.created !== undefined ? { created: options.created } : {}),
      },
    ),
  };
};

export const routeOpenAIImagesEditsViaGeminiGenerateContent = (
  request: OpenAIImagesEditsRequest,
  resolvedImages: readonly CanonicalInlineImage[],
  options?: { readonly created?: number },
): TranslateTrip<
  GeminiGenerateContentPayload<TextValue>,
  OpenAIImagesStreamEvent,
  GeminiGenerateContentStreamEvent
> | TranslateInputError => {
  const built = captureImageInputError(() => {
    const parsed = readOpenAIImagesEditsRequest(request);
    const target = writeGeminiGenerateContentImagePayload(parsed.request, parsed.prompt, resolvedImages);
    return { target, echo: parsed.echo };
  });
  if (built.type === 'input-error') return built;
  const { target, echo } = built.value;
  return {
    type: 'trip',
    target,
    error: geminiToOpenAIError,
    events: frames => writeOpenAIImagesEvents(
      readGeminiGenerateContentImageEvents(frames),
      {
        operation: 'edit',
        echo,
        ...(options?.created !== undefined ? { created: options.created } : {}),
      },
    ),
  };
};

export const routeCanonicalImageViaOpenAIImagesGenerations = (
  request: CanonicalImageRequest,
  prompt: string,
  options: { readonly modelVersion: string },
): TranslateTrip<
  OpenAIImagesGenerationsPayload,
  GeminiGenerateContentStreamEvent,
  OpenAIImagesStreamEvent
> => ({
  type: 'trip',
  target: writeOpenAIImagesGenerationsPayload(request, prompt),
  error: openAIToGeminiError,
  events: frames => writeGeminiGenerateContentImageEvents(
    readOpenAIImagesEvents(frames),
    { modelVersion: options.modelVersion },
  ),
});

export const routeCanonicalImageViaOpenAIImagesEdits = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
  options: { readonly modelVersion: string },
): TranslateTrip<
  OpenAIImagesEditsRequest,
  GeminiGenerateContentStreamEvent,
  OpenAIImagesStreamEvent
> => ({
  type: 'trip',
  target: writeOpenAIImagesEditsRequest(request, prompt, uploadedImages),
  error: openAIToGeminiError,
  events: frames => writeGeminiGenerateContentImageEvents(
    readOpenAIImagesEvents(frames),
    { modelVersion: options.modelVersion },
  ),
});
