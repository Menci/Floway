import type { GeminiInlineImagePart, ImageTranslationResult } from './gemini-to-openai.ts';
import {
  isImageMediaType,
  mediaTypeEssence,
  sseFrame,
  type TextValue,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentImageConfig,
  GeminiGenerateContentImageOutputOptions,
  GeminiGenerateContentModalityTokenCount,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
  OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';

// Standard aspect ratios supported across Gemini image generation models.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3212
const GEMINI_ASPECT_RATIOS: readonly { readonly label: string; readonly ratio: number }[] = [
  { label: '1:1', ratio: 1 },
  { label: '3:2', ratio: 3 / 2 },
  { label: '2:3', ratio: 2 / 3 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '5:4', ratio: 5 / 4 },
  { label: '4:5', ratio: 4 / 5 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
  { label: '21:9', ratio: 21 / 9 },
];

export interface OpenAIImageResponseEchoMetadata {
  readonly background?: 'transparent' | 'opaque';
  readonly outputFormat?: 'png' | 'jpeg' | 'webp';
  readonly size?: string;
  readonly quality?: string;
}

export interface ValidatedOpenAIImageOptions {
  readonly prompt: string;
  readonly stream: boolean;
  readonly imageConfig?: GeminiGenerateContentImageConfig;
  readonly echoMetadata: OpenAIImageResponseEchoMetadata;
}

export interface TranslatedOpenAIImageToGemini {
  readonly payload: GeminiGenerateContentPayload<TextValue>;
  readonly stream: boolean;
  readonly echoMetadata: OpenAIImageResponseEchoMetadata;
}

const parseOptionalString = (raw: unknown, field: string): ImageTranslationResult<string | undefined> => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, message: `${field} must be a string.` };
  return { ok: true, value: raw };
};

// Accepts native JSON integers and multipart form string integers.
const parseOptionalInteger = (raw: unknown, field: string): ImageTranslationResult<number | undefined> => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return { ok: false, message: `${field} must be an integer.` };
    return { ok: true, value: raw };
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed)) return { ok: true, value: parsed };
  }
  return { ok: false, message: `${field} must be an integer.` };
};

// Accepts native JSON booleans and multipart form string booleans.
const parseOptionalBoolean = (raw: unknown, field: string): ImageTranslationResult<boolean | undefined> => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true') return { ok: true, value: true };
    if (normalized === 'false') return { ok: true, value: false };
  }
  return { ok: false, message: `${field} must be a boolean.` };
};

export const mapOpenAIImageSizeToAspectRatio = (
  size: string,
): ImageTranslationResult<string | undefined> => {
  const trimmed = size.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'auto') {
    return { ok: true, value: undefined };
  }
  const match = /^(\d+)x(\d+)$/i.exec(trimmed);
  if (match === null) {
    return { ok: false, message: `Unsupported image size '${size}'. Expected 'auto' or '<width>x<height>'.` };
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ok: false, message: `Invalid image size '${size}'.` };
  }
  const targetRatio = width / height;
  let best = GEMINI_ASPECT_RATIOS[0]!;
  let bestDistance = Math.abs(Math.log(targetRatio / best.ratio));
  for (let i = 1; i < GEMINI_ASPECT_RATIOS.length; i++) {
    const candidate = GEMINI_ASPECT_RATIOS[i]!;
    const distance = Math.abs(Math.log(targetRatio / candidate.ratio));
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return { ok: true, value: best.label };
};

// Maps OpenAI `background` to Gemini `ImageConfig.background` enum values.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L1464-L1481
const mapOpenAIImageBackgroundToGemini = (
  raw: string,
): ImageTranslationResult<'AUTO' | 'TRANSPARENT' | 'OPAQUE'> => {
  switch (raw.trim().toLowerCase()) {
  case 'auto':
    return { ok: true, value: 'AUTO' };
  case 'transparent':
    return { ok: true, value: 'TRANSPARENT' };
  case 'opaque':
    return { ok: true, value: 'OPAQUE' };
  default:
    return { ok: false, message: `Unsupported background '${raw}'. Expected 'auto', 'transparent', or 'opaque'.` };
  }
};

const mapOpenAIOutputFormatToMime = (
  raw: string,
): ImageTranslationResult<{ readonly mimeType: string; readonly format: 'png' | 'jpeg' | 'webp' }> => {
  switch (raw.trim().toLowerCase()) {
  case 'png':
  case 'image/png':
    return { ok: true, value: { mimeType: 'image/png', format: 'png' } };
  case 'jpeg':
  case 'jpg':
  case 'image/jpeg':
  case 'image/jpg':
    return { ok: true, value: { mimeType: 'image/jpeg', format: 'jpeg' } };
  case 'webp':
  case 'image/webp':
    return { ok: true, value: { mimeType: 'image/webp', format: 'webp' } };
  default:
    return { ok: false, message: `Unsupported output_format '${raw}'. Expected 'png', 'jpeg', or 'webp'.` };
  }
};

export const mimeToOpenAIOutputFormat = (
  mimeType: string | undefined,
): 'png' | 'jpeg' | 'webp' | undefined => {
  if (mimeType === undefined) return undefined;
  const essence = mediaTypeEssence(mimeType);
  switch (essence) {
  case 'image/png':
  case 'image/x-png':
    return 'png';
  case 'image/jpeg':
  case 'image/jpg':
  case 'image/pjpeg':
    return 'jpeg';
  case 'image/webp':
    return 'webp';
  default:
    return undefined;
  }
};

const validateOpenAIImageParams = (
  params: Readonly<Record<string, unknown>>,
): ImageTranslationResult<ValidatedOpenAIImageOptions> => {
  const promptRaw = parseOptionalString(params.prompt, 'prompt');
  if (!promptRaw.ok) return promptRaw;
  const prompt = promptRaw.value?.trim() ?? '';
  if (prompt.length === 0) {
    return { ok: false, message: 'prompt must be a non-empty string.' };
  }

  const nRaw = parseOptionalInteger(params.n, 'n');
  if (!nRaw.ok) return nRaw;
  if (nRaw.value !== undefined) {
    if (nRaw.value < 1) {
      return { ok: false, message: 'n must be a positive integer.' };
    }
    // Gemini image models reject `candidateCount > 1` at the API boundary.
    if (nRaw.value > 1) {
      return { ok: false, message: `Gemini image targets support n = 1 only; received n = ${nRaw.value}.` };
    }
  }

  const responseFormatRaw = parseOptionalString(params.response_format, 'response_format');
  if (!responseFormatRaw.ok) return responseFormatRaw;
  if (responseFormatRaw.value !== undefined) {
    const normalized = responseFormatRaw.value.trim().toLowerCase();
    if (normalized === 'url') {
      return { ok: false, message: "Gemini image targets do not support response_format 'url'; use 'b64_json'." };
    }
    if (normalized !== 'b64_json') {
      return { ok: false, message: `Unsupported response_format '${responseFormatRaw.value}'.` };
    }
  }

  const streamRaw = parseOptionalBoolean(params.stream, 'stream');
  if (!streamRaw.ok) return streamRaw;
  const stream = streamRaw.value ?? false;

  const sizeRaw = parseOptionalString(params.size, 'size');
  if (!sizeRaw.ok) return sizeRaw;
  let aspectRatio: string | undefined;
  let echoSize: string | undefined;
  if (sizeRaw.value !== undefined) {
    const mapped = mapOpenAIImageSizeToAspectRatio(sizeRaw.value);
    if (!mapped.ok) return mapped;
    aspectRatio = mapped.value;
    if (mapped.value !== undefined) echoSize = sizeRaw.value.trim();
  }

  const backgroundRaw = parseOptionalString(params.background, 'background');
  if (!backgroundRaw.ok) return backgroundRaw;
  let geminiBackground: 'AUTO' | 'TRANSPARENT' | 'OPAQUE' | undefined;
  let echoBackground: 'transparent' | 'opaque' | undefined;
  if (backgroundRaw.value !== undefined) {
    const mapped = mapOpenAIImageBackgroundToGemini(backgroundRaw.value);
    if (!mapped.ok) return mapped;
    geminiBackground = mapped.value;
    if (mapped.value === 'TRANSPARENT') echoBackground = 'transparent';
    if (mapped.value === 'OPAQUE') echoBackground = 'opaque';
  }

  const outputFormatRaw = parseOptionalString(params.output_format, 'output_format');
  if (!outputFormatRaw.ok) return outputFormatRaw;
  let outputMimeType: string | undefined;
  let echoOutputFormat: 'png' | 'jpeg' | 'webp' | undefined;
  if (outputFormatRaw.value !== undefined) {
    const mapped = mapOpenAIOutputFormatToMime(outputFormatRaw.value);
    if (!mapped.ok) return mapped;
    outputMimeType = mapped.value.mimeType;
    echoOutputFormat = mapped.value.format;
  }

  const compressionRaw = parseOptionalInteger(params.output_compression, 'output_compression');
  if (!compressionRaw.ok) return compressionRaw;
  let compressionQuality: number | undefined;
  if (compressionRaw.value !== undefined) {
    if (compressionRaw.value < 0 || compressionRaw.value > 100) {
      return { ok: false, message: 'output_compression must be an integer between 0 and 100.' };
    }
    compressionQuality = compressionRaw.value;
  }

  const qualityRaw = parseOptionalString(params.quality, 'quality');
  if (!qualityRaw.ok) return qualityRaw;
  const echoQuality = qualityRaw.value !== undefined && qualityRaw.value.trim().toLowerCase() !== 'auto'
    ? qualityRaw.value.trim()
    : undefined;

  const imageOutputOptions: GeminiGenerateContentImageOutputOptions = {
    ...(outputMimeType !== undefined ? { mimeType: outputMimeType } : {}),
    ...(compressionQuality !== undefined ? { compressionQuality } : {}),
  };

  // Omit `imageSize` so models that only accept `aspectRatio` in `ImageConfig`
  // (such as `gemini-2.5-flash-image`) work alongside newer models.
  const imageConfig: GeminiGenerateContentImageConfig = {
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(geminiBackground !== undefined ? { background: geminiBackground } : {}),
    ...(Object.keys(imageOutputOptions).length > 0 ? { imageOutputOptions } : {}),
  };

  return {
    ok: true,
    value: {
      prompt,
      stream,
      ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
      echoMetadata: {
        ...(echoBackground !== undefined ? { background: echoBackground } : {}),
        ...(echoOutputFormat !== undefined ? { outputFormat: echoOutputFormat } : {}),
        ...(echoSize !== undefined ? { size: echoSize } : {}),
        ...(echoQuality !== undefined ? { quality: echoQuality } : {}),
      },
    },
  };
};

export const translateOpenAIImagesGenerationsToGemini = (
  payload: OpenAIImagesGenerationsPayload,
): ImageTranslationResult<TranslatedOpenAIImageToGemini> => {
  const validated = validateOpenAIImageParams(payload);
  if (!validated.ok) return validated;

  return {
    ok: true,
    value: {
      payload: {
        contents: [{ role: 'user', parts: [{ text: validated.value.prompt }] }],
        generationConfig: {
          responseModalities: ['IMAGE'],
          ...(validated.value.imageConfig !== undefined ? { imageConfig: validated.value.imageConfig } : {}),
        },
      },
      stream: validated.value.stream,
      echoMetadata: validated.value.echoMetadata,
    },
  };
};

export const validateOpenAIImagesEditsForGemini = (
  request: OpenAIImagesEditsRequest,
): ImageTranslationResult<ValidatedOpenAIImageOptions> => {
  if (request.mask !== undefined) {
    return { ok: false, message: 'Gemini image targets do not support image edit masks.' };
  }
  if (request.images.length === 0) {
    return { ok: false, message: 'Image edits require at least one input image.' };
  }
  return validateOpenAIImageParams(request.parameters);
};

export const buildGeminiPayloadFromOpenAIImagesEdits = (
  validated: ValidatedOpenAIImageOptions,
  resolvedImages: readonly GeminiInlineImagePart[],
): TranslatedOpenAIImageToGemini => {
  const parts: GeminiGenerateContentPart<TextValue>[] = [
    ...resolvedImages.map(image => ({
      inlineData: {
        mimeType: image.mimeType,
        data: image.data,
      },
    })),
    { text: validated.prompt },
  ];

  return {
    payload: {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(validated.imageConfig !== undefined ? { imageConfig: validated.imageConfig } : {}),
      },
    },
    stream: validated.stream,
    echoMetadata: validated.echoMetadata,
  };
};

const sumModalityTokens = (
  details: readonly GeminiGenerateContentModalityTokenCount[] | undefined,
  modality: string,
): number => {
  if (details === undefined) return 0;
  let total = 0;
  for (const entry of details) {
    if (entry.modality?.toUpperCase() === modality && typeof entry.tokenCount === 'number') {
      total += entry.tokenCount;
    }
  }
  return total;
};

export const openAIImagesUsageFromGeminiUsage = (
  usage: GeminiGenerateContentUsageMetadata | undefined,
): OpenAIImagesUsageEx | undefined => {
  if (usage === undefined) return undefined;

  const hasInput = usage.promptTokenCount !== undefined || usage.toolUsePromptTokenCount !== undefined;
  const hasOutput = usage.candidatesTokenCount !== undefined || usage.thoughtsTokenCount !== undefined;
  if (!hasInput && !hasOutput && usage.totalTokenCount === undefined) return undefined;

  const inputTotal = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
  const candidatesTokens = usage.candidatesTokenCount ?? 0;
  const outputTotal = candidatesTokens + (usage.thoughtsTokenCount ?? 0);

  const hasPromptDetails = Array.isArray(usage.promptTokensDetails) && usage.promptTokensDetails.length > 0;
  const hasCandidatesDetails = Array.isArray(usage.candidatesTokensDetails) && usage.candidatesTokensDetails.length > 0;

  const inputImage = hasPromptDetails ? Math.min(inputTotal, sumModalityTokens(usage.promptTokensDetails, 'IMAGE')) : 0;
  const inputText = inputTotal - inputImage;
  const outputImage = hasCandidatesDetails ? Math.min(candidatesTokens, sumModalityTokens(usage.candidatesTokensDetails, 'IMAGE')) : 0;
  const outputText = outputTotal - outputImage;

  const totalTokens = usage.totalTokenCount ?? (inputTotal + outputTotal);

  return {
    ...(hasInput ? { input_tokens: inputTotal } : {}),
    ...(hasOutput ? { output_tokens: outputTotal } : {}),
    total_tokens: totalTokens,
    ...(hasInput && hasPromptDetails
      ? { input_tokens_details: { text_tokens: inputText, image_tokens: inputImage } }
      : {}),
    ...(hasOutput && hasCandidatesDetails
      ? { output_tokens_details: { text_tokens: outputText, image_tokens: outputImage } }
      : {}),
  };
};

export const openAIImagesResultFromGeminiResponse = (
  response: GeminiGenerateContentResult,
  echo: OpenAIImageResponseEchoMetadata = {},
  created = Math.floor(Date.now() / 1000),
): ImageTranslationResult<OpenAIImagesResultEx> => {
  const images: { readonly mimeType: string; readonly b64Json: string }[] = [];
  const textParts: string[] = [];
  const finishReasons: string[] = [];

  for (const candidate of response.candidates ?? []) {
    if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
      finishReasons.push(candidate.finishReason);
    }
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) continue;
      if (part.inlineData !== undefined) {
        const essence = mediaTypeEssence(part.inlineData.mimeType);
        if (
          essence !== null
          && isImageMediaType(essence)
          && typeof part.inlineData.data === 'string'
          && part.inlineData.data.length > 0
        ) {
          images.push({ mimeType: essence, b64Json: part.inlineData.data });
        }
        continue;
      }
      if (typeof part.text === 'string' && part.text.trim().length > 0) {
        textParts.push(part.text.trim());
      }
    }
  }

  if (images.length === 0) {
    const details: string[] = [];
    if (typeof response.promptFeedback?.blockReason === 'string' && response.promptFeedback.blockReason.length > 0) {
      details.push(`blockReason=${response.promptFeedback.blockReason}`);
    }
    if (finishReasons.length > 0) {
      details.push(`finishReason=${finishReasons.join(',')}`);
    }
    if (textParts.length > 0) {
      details.push(`text=${JSON.stringify(textParts.join(' ').slice(0, 200))}`);
    }
    const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
    return {
      ok: false,
      message: `Gemini upstream did not return an image${suffix}.`,
    };
  }

  const outputFormat = mimeToOpenAIOutputFormat(images[0]!.mimeType) ?? echo.outputFormat;
  const usage = openAIImagesUsageFromGeminiUsage(response.usageMetadata);

  return {
    ok: true,
    value: {
      created,
      data: images.map(image => ({ b64_json: image.b64Json })),
      ...(echo.background !== undefined ? { background: echo.background } : {}),
      ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
      ...(echo.size !== undefined ? { size: echo.size } : {}),
      ...(echo.quality !== undefined ? { quality: echo.quality } : {}),
      ...(usage !== undefined ? { usage } : {}),
    },
  };
};

export const openAIImagesCompletedItemFromResult = (
  operation: 'generation' | 'edit',
  result: OpenAIImagesResultEx,
): ImageTranslationResult<OpenAIImagesStreamItem> => {
  const firstB64 = result.data?.[0]?.b64_json;
  if (typeof firstB64 !== 'string' || firstB64.length === 0) {
    return { ok: false, message: 'Translated image result did not contain inline image data.' };
  }
  const type = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const event: OpenAIImagesStreamEvent = {
    type,
    b64_json: firstB64,
    created_at: result.created,
    ...(result.background !== undefined ? { background: result.background } : {}),
    ...(result.output_format !== undefined ? { output_format: result.output_format } : {}),
    ...(result.size !== undefined ? { size: result.size } : {}),
    ...(result.quality !== undefined ? { quality: result.quality } : {}),
    ...(result.usage !== undefined ? { usage: result.usage } : {}),
  };
  return {
    ok: true,
    value: {
      event,
      frame: sseFrame(JSON.stringify(event), type),
    },
  };
};
