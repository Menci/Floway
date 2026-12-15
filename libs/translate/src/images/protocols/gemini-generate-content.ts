import { geminiGenerateContentErrorFromIR } from '../../protocols/gemini-generate-content/as-source/error.ts';
import { readOpenAIChatCompletionsErrorBody } from '../../protocols/openai-chat-completions/as-target/error.ts';
import {
  mimeToOutputFormat,
  outputFormatToMime,
  parseAspectRatio,
  parsePixelDimensions,
  type CanonicalGeneratedImage,
  type CanonicalImageAspectRatio,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalImageSize,
  type CanonicalImageUsage,
  type CanonicalInlineImage,
  type ImageBackground,
  type ImageOutputFormat,
  type ImageTranslationResult,
} from '../canonical.ts';
import {
  isImageMediaType,
  isTextValue,
  mediaTypeEssence,
  type TextValue,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentPartKind,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentImageConfig,
  type GeminiGenerateContentImageOutputOptions,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';

interface AspectRatioOption {
  readonly label: string;
  readonly ratio: number;
}

// Standard aspect ratios supported across Gemini image generation models.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3212
const GEMINI_IMAGE_ASPECT_RATIOS: readonly [AspectRatioOption, ...AspectRatioOption[]] = [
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

const closestGeminiAspectRatioForDimensions = (width: number, height: number): string => {
  const targetRatio = width / height;
  const [first, ...rest] = GEMINI_IMAGE_ASPECT_RATIOS;
  let best = first;
  let bestDistance = Math.abs(Math.log(targetRatio / best.ratio));
  for (const candidate of rest) {
    const distance = Math.abs(Math.log(targetRatio / candidate.ratio));
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best.label;
};

// Symbolic sizes defined by Gemini `ImageConfig.imageSize` / `ImageSize` enum.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3213-L3218
const GEMINI_SYMBOLIC_IMAGE_SIZES = new Set([
  'IMAGE_SIZE_UNSPECIFIED',
  'IMAGE_SIZE_FIVE_TWELVE',
  'IMAGE_SIZE_ONE_K',
  'IMAGE_SIZE_TWO_K',
  'IMAGE_SIZE_FOUR_K',
  '512',
  '512PX',
  '0.5K',
  '1K',
  '2K',
  '4K',
  '8K',
]);

// Named aspect ratios defined by `ImageResponseFormat.aspectRatio` (`AspectRatio` enum).
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3212
const GEMINI_NAMED_ASPECT_RATIOS: Readonly<Record<string, string>> = {
  ASPECT_RATIO_ONE_BY_ONE: '1:1',
  ASPECT_RATIO_TWO_BY_THREE: '2:3',
  ASPECT_RATIO_THREE_BY_TWO: '3:2',
  ASPECT_RATIO_THREE_BY_FOUR: '3:4',
  ASPECT_RATIO_FOUR_BY_THREE: '4:3',
  ASPECT_RATIO_FOUR_BY_FIVE: '4:5',
  ASPECT_RATIO_FIVE_BY_FOUR: '5:4',
  ASPECT_RATIO_NINE_BY_SIXTEEN: '9:16',
  ASPECT_RATIO_SIXTEEN_BY_NINE: '16:9',
  ASPECT_RATIO_TWENTY_ONE_BY_NINE: '21:9',
  ASPECT_RATIO_ONE_BY_EIGHT: '1:8',
  ASPECT_RATIO_EIGHT_BY_ONE: '8:1',
  ASPECT_RATIO_ONE_BY_FOUR: '1:4',
  ASPECT_RATIO_FOUR_BY_ONE: '4:1',
};

const normalizeGeminiAspectRatio = (
  aspectRatio: string,
): ImageTranslationResult<CanonicalImageAspectRatio | undefined> => {
  const trimmed = aspectRatio.trim();
  const upper = trimmed.toUpperCase();
  if (upper === 'ASPECT_RATIO_UNSPECIFIED') return { ok: true, value: undefined };
  const label = GEMINI_NAMED_ASPECT_RATIOS[upper] ?? trimmed.replace(/^ASPECT_RATIO_/i, '').replace('_', ':');
  const dims = parseAspectRatio(label);
  if (dims === null) {
    return { ok: false, message: `Unsupported generationConfig.imageConfig.aspectRatio '${aspectRatio}'.` };
  }
  return { ok: true, value: { label, ...dims } };
};

const parseGeminiImageSizing = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<{
  readonly size?: CanonicalImageSize;
  readonly aspectRatio?: CanonicalImageAspectRatio;
}> => {
  const imageConfig = payload.generationConfig?.imageConfig;
  const responseFormatImage = payload.generationConfig?.responseFormat?.image;
  let size: CanonicalImageSize | undefined;
  const imageSize = imageConfig?.imageSize ?? responseFormatImage?.imageSize;
  if (imageSize !== undefined && imageSize.trim() !== '') {
    const trimmed = imageSize.trim();
    if (trimmed.toLowerCase() === 'auto') {
      size = 'auto';
    } else {
      const dims = parsePixelDimensions(trimmed);
      if (dims !== null) {
        size = { raw: trimmed, ...dims };
      } else if (!GEMINI_SYMBOLIC_IMAGE_SIZES.has(trimmed.toUpperCase())) {
        return { ok: false, message: `Unsupported generationConfig.imageConfig.imageSize '${imageSize}'.` };
      }
    }
  }

  let aspectRatio: CanonicalImageAspectRatio | undefined;
  const rawRatio = imageConfig?.aspectRatio ?? responseFormatImage?.aspectRatio;
  if (rawRatio !== undefined && rawRatio.trim() !== '') {
    const normalized = normalizeGeminiAspectRatio(rawRatio);
    if (!normalized.ok) return normalized;
    aspectRatio = normalized.value;
  }

  return {
    ok: true,
    value: {
      ...(size !== undefined ? { size } : {}),
      ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    },
  };
};

// Maps Gemini `ImageConfig.background` enum values to canonical background values.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L1464-L1481
const parseGeminiBackground = (
  raw: string | undefined,
): ImageTranslationResult<ImageBackground | undefined> => {
  if (raw === undefined) return { ok: true, value: undefined };
  switch (raw.toUpperCase()) {
  case 'BACKGROUND_UNSPECIFIED':
  case 'AUTO':
    return { ok: true, value: 'auto' };
  case 'TRANSPARENT':
    return { ok: true, value: 'transparent' };
  case 'OPAQUE':
    return { ok: true, value: 'opaque' };
  default:
    return { ok: false, message: `Unsupported generationConfig.imageConfig.background '${raw}'.` };
  }
};

const toGeminiBackground = (background: ImageBackground): 'AUTO' | 'TRANSPARENT' | 'OPAQUE' => {
  switch (background) {
  case 'auto': return 'AUTO';
  case 'transparent': return 'TRANSPARENT';
  case 'opaque': return 'OPAQUE';
  }
};

const parseGeminiOutputFormat = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<{
  readonly outputFormat?: ImageOutputFormat;
  readonly outputCompression?: number;
}> => {
  const imageOutputOptions = payload.generationConfig?.imageConfig?.imageOutputOptions;
  const raw = imageOutputOptions?.mimeType ?? payload.generationConfig?.responseFormat?.image?.mimeType;
  let outputFormat: ImageOutputFormat | undefined;
  if (raw !== undefined) {
    outputFormat = mimeToOutputFormat(raw);
    if (outputFormat === undefined) {
      switch (raw.trim().toLowerCase()) {
      case 'image_png':
        outputFormat = 'png';
        break;
      case 'image_jpeg':
        outputFormat = 'jpeg';
        break;
      case 'image_webp':
        outputFormat = 'webp';
        break;
      default:
        return { ok: false, message: `Unsupported Gemini image output mimeType '${raw}'.` };
      }
    }
  }

  const compression = imageOutputOptions?.compressionQuality;
  let outputCompression: number | undefined;
  if (compression !== undefined) {
    if (!Number.isInteger(compression) || compression < 0 || compression > 100) {
      return {
        ok: false,
        message: 'generationConfig.imageConfig.imageOutputOptions.compressionQuality must be an integer between 0 and 100.',
      };
    }
    outputCompression = compression;
  }

  return {
    ok: true,
    value: {
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(outputCompression !== undefined ? { outputCompression } : {}),
    },
  };
};

export interface ParsedGeminiGenerateContentImageRequest {
  readonly request: CanonicalImageRequest;
  readonly promptSegments: readonly TextValue[];
  readonly inputImages: readonly CanonicalInlineImage[];
}

export const canonicalImageRequestFromGeminiGenerateContent = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<ParsedGeminiGenerateContentImageRequest> => {
  if ((payload.tools?.length ?? 0) > 0) {
    return { ok: false, message: 'Image generation targets do not support Gemini tools.' };
  }

  const sizing = parseGeminiImageSizing(payload);
  if (!sizing.ok) return sizing;

  const background = parseGeminiBackground(payload.generationConfig?.imageConfig?.background);
  if (!background.ok) return background;

  const format = parseGeminiOutputFormat(payload);
  if (!format.ok) return format;

  const candidateCount = payload.generationConfig?.candidateCount;
  if (candidateCount !== undefined && (!Number.isInteger(candidateCount) || candidateCount < 1)) {
    return { ok: false, message: 'generationConfig.candidateCount must be a positive integer.' };
  }

  const promptSegments: TextValue[] = [];
  const inputImages: CanonicalInlineImage[] = [];

  if (payload.systemInstruction?.parts !== undefined) {
    for (const part of payload.systemInstruction.parts) {
      if (part.thought === true) continue;
      if (isTextValue(part.text)) promptSegments.push(part.text);
    }
  }

  for (const content of payload.contents ?? []) {
    for (const part of content.parts ?? []) {
      let kind: ReturnType<typeof geminiGenerateContentPartKind>;
      try {
        kind = geminiGenerateContentPartKind(part);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      if (kind === null) continue;
      if (part.thought === true) continue;
      if (kind === 'text') {
        promptSegments.push(part.text!);
        continue;
      }
      if (kind === 'inline_data') {
        const inlineData = part.inlineData!;
        const essence = mediaTypeEssence(inlineData.mimeType);
        if (essence === null || !isImageMediaType(essence)) {
          return {
            ok: false,
            message: `Unsupported non-image inlineData MIME type '${inlineData.mimeType}' for image generation.`,
          };
        }
        inputImages.push({ mimeType: essence, data: inlineData.data });
        continue;
      }
      return { ok: false, message: `Image generation targets do not support '${kind}' parts.` };
    }
  }

  return {
    ok: true,
    value: {
      request: {
        operation: inputImages.length > 0 ? 'edit' : 'generate',
        n: candidateCount ?? 1,
        ...(sizing.value.size !== undefined ? { size: sizing.value.size } : {}),
        ...(sizing.value.aspectRatio !== undefined ? { aspectRatio: sizing.value.aspectRatio } : {}),
        ...(background.value !== undefined ? { background: background.value } : {}),
        ...(format.value.outputFormat !== undefined ? { outputFormat: format.value.outputFormat } : {}),
        ...(format.value.outputCompression !== undefined ? { outputCompression: format.value.outputCompression } : {}),
      },
      promptSegments,
      inputImages,
    },
  };
};

// Target-side static constraints independent of resolved reference images, so
// callers can reject incompatible edit requests before performing image I/O.
export const geminiGenerateContentImageRequestIncompatibility = (
  request: CanonicalImageRequest,
): string | null => {
  if (request.hasMask === true) {
    return 'Gemini image targets do not support image edit masks.';
  }
  // Gemini image models reject `candidateCount > 1` at the API boundary.
  if (request.n > 1) {
    return `Gemini image targets support n = 1 only; received n = ${request.n}.`;
  }
  if (request.responseFormat === 'url') {
    return "Gemini image targets do not support response_format 'url'; use 'b64_json'.";
  }
  return null;
};

export const geminiGenerateContentPayloadFromCanonicalImage = (
  request: CanonicalImageRequest,
  prompt: string,
  resolvedImages: readonly CanonicalInlineImage[],
): ImageTranslationResult<GeminiGenerateContentPayload<TextValue>> => {
  const incompatibility = geminiGenerateContentImageRequestIncompatibility(request);
  if (incompatibility !== null) {
    return { ok: false, message: incompatibility };
  }
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length === 0) {
    return { ok: false, message: 'prompt must be a non-empty string.' };
  }
  if (request.operation === 'edit' && resolvedImages.length === 0) {
    return { ok: false, message: 'Image edits require at least one input image.' };
  }

  const aspectRatio = request.aspectRatio?.label
    ?? (request.size !== undefined && request.size !== 'auto'
      ? closestGeminiAspectRatioForDimensions(request.size.width, request.size.height)
      : undefined);

  const imageOutputOptions: GeminiGenerateContentImageOutputOptions = {
    ...(request.outputFormat !== undefined ? { mimeType: outputFormatToMime(request.outputFormat) } : {}),
    ...(request.outputCompression !== undefined ? { compressionQuality: request.outputCompression } : {}),
  };

  // Omit `imageSize` so models that only accept `aspectRatio` in `ImageConfig`
  // (such as `gemini-2.5-flash-image`) work alongside newer models.
  const imageConfig: GeminiGenerateContentImageConfig = {
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(request.background !== undefined ? { background: toGeminiBackground(request.background) } : {}),
    ...(Object.keys(imageOutputOptions).length > 0 ? { imageOutputOptions } : {}),
  };

  const parts: GeminiGenerateContentPart<TextValue>[] = [
    ...resolvedImages.map(image => ({
      inlineData: { mimeType: image.mimeType, data: image.data },
    })),
    { text: trimmedPrompt },
  ];

  return {
    ok: true,
    value: {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
      },
    },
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

const canonicalUsageFromGemini = (
  usage: GeminiGenerateContentUsageMetadata | undefined,
): CanonicalImageUsage | undefined => {
  if (usage === undefined) return undefined;
  const hasInput = usage.promptTokenCount !== undefined || usage.toolUsePromptTokenCount !== undefined;
  const hasOutput = usage.candidatesTokenCount !== undefined || usage.thoughtsTokenCount !== undefined;
  if (!hasInput && !hasOutput && usage.totalTokenCount === undefined) return undefined;

  const inputTokens = (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0);
  const candidatesTokens = usage.candidatesTokenCount ?? 0;
  const outputTokens = candidatesTokens + (usage.thoughtsTokenCount ?? 0);
  const totalTokens = usage.totalTokenCount ?? (inputTokens + outputTokens);

  const hasPromptDetails = Array.isArray(usage.promptTokensDetails) && usage.promptTokensDetails.length > 0;
  const hasCandidatesDetails = Array.isArray(usage.candidatesTokensDetails) && usage.candidatesTokensDetails.length > 0;

  const inputImageTokens = hasPromptDetails ? Math.min(inputTokens, sumModalityTokens(usage.promptTokensDetails, 'IMAGE')) : undefined;
  const inputTextTokens = inputImageTokens !== undefined ? inputTokens - inputImageTokens : undefined;
  const outputImageTokens = hasCandidatesDetails ? Math.min(candidatesTokens, sumModalityTokens(usage.candidatesTokensDetails, 'IMAGE')) : undefined;
  const outputTextTokens = outputImageTokens !== undefined ? outputTokens - outputImageTokens : undefined;

  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    totalTokens,
    ...(hasInput && inputTextTokens !== undefined ? { inputTextTokens } : {}),
    ...(hasInput && inputImageTokens !== undefined ? { inputImageTokens } : {}),
    ...(hasOutput && outputTextTokens !== undefined ? { outputTextTokens } : {}),
    ...(hasOutput && outputImageTokens !== undefined ? { outputImageTokens } : {}),
  };
};

export const canonicalImageResponseFromGeminiGenerateContent = (
  response: GeminiGenerateContentResult,
): ImageTranslationResult<CanonicalImageResponse> => {
  const images: CanonicalGeneratedImage[] = [];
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

  const [first, ...rest] = images;
  if (first === undefined) {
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
    return { ok: false, message: `Gemini upstream did not return an image${suffix}.` };
  }

  const usage = canonicalUsageFromGemini(response.usageMetadata);
  return {
    ok: true,
    value: {
      images: [first, ...rest],
      ...(usage !== undefined ? { usage } : {}),
    },
  };
};

const modalityDetailsFromCanonical = (
  textTokens: number | undefined,
  imageTokens: number | undefined,
): GeminiGenerateContentModalityTokenCount[] | undefined => {
  const out: GeminiGenerateContentModalityTokenCount[] = [];
  if (typeof textTokens === 'number' && textTokens > 0) {
    out.push({ modality: 'TEXT', tokenCount: textTokens });
  }
  if (typeof imageTokens === 'number' && imageTokens > 0) {
    out.push({ modality: 'IMAGE', tokenCount: imageTokens });
  }
  return out.length > 0 ? out : undefined;
};

const geminiUsageFromCanonical = (
  usage: CanonicalImageUsage | undefined,
): GeminiGenerateContentUsageMetadata | undefined => {
  if (usage === undefined) return undefined;
  const promptTokensDetails = modalityDetailsFromCanonical(usage.inputTextTokens, usage.inputImageTokens);
  const candidatesTokensDetails = modalityDetailsFromCanonical(usage.outputTextTokens, usage.outputImageTokens);
  const out: GeminiGenerateContentUsageMetadata = {
    ...(typeof usage.inputTokens === 'number' ? { promptTokenCount: usage.inputTokens } : {}),
    ...(typeof usage.outputTokens === 'number' ? { candidatesTokenCount: usage.outputTokens } : {}),
    ...(typeof usage.totalTokens === 'number' ? { totalTokenCount: usage.totalTokens } : {}),
    ...(promptTokensDetails !== undefined ? { promptTokensDetails } : {}),
    ...(candidatesTokensDetails !== undefined ? { candidatesTokensDetails } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const geminiGenerateContentResultFromCanonicalImage = (
  response: CanonicalImageResponse,
  modelVersion: string,
): GeminiGenerateContentResult => {
  const candidates: GeminiGenerateContentCandidate[] = response.images.map((image, index) => ({
    index,
    content: {
      role: 'model',
      parts: [{ inlineData: { mimeType: image.mimeType, data: image.b64Json } }],
    },
    finishReason: 'STOP',
  }));
  const usageMetadata = geminiUsageFromCanonical(response.usage);
  return {
    modelVersion,
    candidates,
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  };
};

export const translateOpenAIImagesErrorToGeminiGenerateContent = (
  status: number,
  body: unknown,
): { readonly status: number; readonly body: GeminiGenerateContentErrorResponse } | undefined => {
  const ir = readOpenAIChatCompletionsErrorBody(body);
  if (ir === undefined) return undefined;
  const restated = geminiGenerateContentErrorFromIR(ir, status);
  return { status: restated.code, body: { error: restated } };
};
