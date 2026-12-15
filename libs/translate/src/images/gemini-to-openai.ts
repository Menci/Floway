import {
  isImageMediaType,
  isTextValue,
  mediaTypeEssence,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentPartKind,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';

const OPENAI_IMAGE_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536', 'auto']);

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

export interface GeminiInlineImagePart {
  readonly mimeType: string;
  readonly data: TextValue;
}

export interface ExtractedGeminiImageRequest {
  readonly textSegments: readonly TextValue[];
  readonly inputImages: readonly GeminiInlineImagePart[];
  readonly n: number;
  readonly size?: string;
  readonly background?: 'transparent' | 'opaque' | 'auto';
  readonly outputFormat?: 'png' | 'jpeg' | 'webp';
  readonly outputCompression?: number;
}

export type ImageTranslationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

export const wantsGeminiImageOutput = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.generationConfig?.responseModalities ?? []).some(
    modality => typeof modality === 'string' && modality.toUpperCase() === 'IMAGE',
  );

export const hasGeminiInlineInputImages = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.contents ?? []).some(content =>
    (content.parts ?? []).some(part => {
      if (part.thought === true || part.inlineData === undefined) return false;
      const essence = mediaTypeEssence(part.inlineData.mimeType);
      return essence !== null && isImageMediaType(essence);
    }));

export const outputFormatToMime = (format: string | undefined): string => {
  switch (format?.toLowerCase()) {
  case 'jpeg':
  case 'jpg':
    return 'image/jpeg';
  case 'webp':
    return 'image/webp';
  default:
    return 'image/png';
  }
};

const mapAspectRatioToSize = (
  aspectRatio: string,
): ImageTranslationResult<string | undefined> => {
  const trimmed = aspectRatio.trim();
  const upper = trimmed.toUpperCase();
  if (upper === 'ASPECT_RATIO_UNSPECIFIED') return { ok: true, value: undefined };
  const normalized = GEMINI_NAMED_ASPECT_RATIOS[upper] ?? trimmed.replace(/^ASPECT_RATIO_/i, '').replace('_', ':');
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(normalized);
  if (match === null) {
    return { ok: false, message: `Unsupported generationConfig.imageConfig.aspectRatio '${aspectRatio}'.` };
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ok: false, message: `Invalid generationConfig.imageConfig.aspectRatio '${aspectRatio}'.` };
  }
  if (width === height) return { ok: true, value: '1024x1024' };
  return { ok: true, value: width > height ? '1536x1024' : '1024x1536' };
};

const resolveOpenAIImageSize = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<string | undefined> => {
  const imageConfig = payload.generationConfig?.imageConfig;
  const responseFormatImage = payload.generationConfig?.responseFormat?.image;
  const imageSize = imageConfig?.imageSize ?? responseFormatImage?.imageSize;
  if (imageSize !== undefined && imageSize.trim() !== '') {
    const trimmedSize = imageSize.trim();
    if (OPENAI_IMAGE_SIZES.has(trimmedSize)) {
      return { ok: true, value: trimmedSize };
    }
    if (!GEMINI_SYMBOLIC_IMAGE_SIZES.has(trimmedSize.toUpperCase())) {
      return { ok: false, message: `Unsupported generationConfig.imageConfig.imageSize '${imageSize}'.` };
    }
  }
  const aspectRatio = imageConfig?.aspectRatio ?? responseFormatImage?.aspectRatio;
  if (aspectRatio !== undefined && aspectRatio.trim() !== '') {
    return mapAspectRatioToSize(aspectRatio);
  }
  return { ok: true, value: undefined };
};

const resolveOpenAIImageBackground = (
  raw: string | undefined,
): ImageTranslationResult<'transparent' | 'opaque' | 'auto' | undefined> => {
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

const resolveOpenAIOutputFormat = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<{
  readonly outputFormat?: 'png' | 'jpeg' | 'webp';
  readonly outputCompression?: number;
}> => {
  const imageOutputOptions = payload.generationConfig?.imageConfig?.imageOutputOptions;
  const raw = imageOutputOptions?.mimeType ?? payload.generationConfig?.responseFormat?.image?.mimeType;
  let outputFormat: 'png' | 'jpeg' | 'webp' | undefined;
  if (raw !== undefined) {
    switch (raw.trim().toLowerCase()) {
    case 'image/png':
    case 'image_png':
      outputFormat = 'png';
      break;
    case 'image/jpeg':
    case 'image/jpg':
    case 'image_jpeg':
      outputFormat = 'jpeg';
      break;
    case 'image/webp':
    case 'image_webp':
      outputFormat = 'webp';
      break;
    default:
      return { ok: false, message: `Unsupported Gemini image output mimeType '${raw}'.` };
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
    if (outputFormat === 'jpeg' || outputFormat === 'webp') {
      outputCompression = compression;
    }
  }

  return {
    ok: true,
    value: {
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(outputCompression !== undefined ? { outputCompression } : {}),
    },
  };
};

// Pure structural extraction for Gemini GenerateContent -> OpenAI Images.
// Leaves LazyText unspilling and binary image upload preparation to the
// data-plane caller so this package stays runtime- and I/O-independent.
export const extractGeminiImageRequest = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ImageTranslationResult<ExtractedGeminiImageRequest> => {
  if ((payload.tools?.length ?? 0) > 0) {
    return { ok: false, message: 'Image generation targets do not support Gemini tools.' };
  }

  const sizeResult = resolveOpenAIImageSize(payload);
  if (!sizeResult.ok) return sizeResult;

  const backgroundResult = resolveOpenAIImageBackground(payload.generationConfig?.imageConfig?.background);
  if (!backgroundResult.ok) return backgroundResult;

  const formatResult = resolveOpenAIOutputFormat(payload);
  if (!formatResult.ok) return formatResult;

  const candidateCount = payload.generationConfig?.candidateCount;
  if (candidateCount !== undefined && (!Number.isInteger(candidateCount) || candidateCount < 1)) {
    return { ok: false, message: 'generationConfig.candidateCount must be a positive integer.' };
  }
  const n = candidateCount ?? 1;

  const textSegments: TextValue[] = [];
  const inputImages: GeminiInlineImagePart[] = [];

  if (payload.systemInstruction?.parts !== undefined) {
    for (const part of payload.systemInstruction.parts) {
      if (part.thought === true) continue;
      if (isTextValue(part.text)) textSegments.push(part.text);
    }
  }

  for (const content of payload.contents ?? []) {
    for (const part of content.parts ?? []) {
      const kind = geminiGenerateContentPartKind(part);
      if (kind === null) continue;
      if (part.thought === true) continue;
      if (kind === 'text') {
        textSegments.push(part.text!);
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
      textSegments,
      inputImages,
      n,
      ...(sizeResult.value !== undefined ? { size: sizeResult.value } : {}),
      ...(backgroundResult.value !== undefined ? { background: backgroundResult.value } : {}),
      ...(formatResult.value.outputFormat !== undefined ? { outputFormat: formatResult.value.outputFormat } : {}),
      ...(formatResult.value.outputCompression !== undefined ? { outputCompression: formatResult.value.outputCompression } : {}),
    },
  };
};

export const buildOpenAIImagesGenerationsFromExtracted = (
  extracted: ExtractedGeminiImageRequest,
  prompt: string,
): OpenAIImagesGenerationsPayload => ({
  prompt,
  n: extracted.n,
  ...(extracted.size !== undefined ? { size: extracted.size } : {}),
  ...(extracted.background !== undefined ? { background: extracted.background } : {}),
  ...(extracted.outputFormat !== undefined ? { output_format: extracted.outputFormat } : {}),
  ...(extracted.outputCompression !== undefined ? { output_compression: extracted.outputCompression } : {}),
});

export const buildOpenAIImagesEditsFromExtracted = (
  extracted: ExtractedGeminiImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
): OpenAIImagesEditsRequest => ({
  images: uploadedImages.map(file => ({ type: 'upload' as const, file })),
  parameters: {
    prompt,
    n: extracted.n,
    ...(extracted.size !== undefined ? { size: extracted.size } : {}),
    ...(extracted.background !== undefined ? { background: extracted.background } : {}),
    ...(extracted.outputFormat !== undefined ? { output_format: extracted.outputFormat } : {}),
    ...(extracted.outputCompression !== undefined ? { output_compression: extracted.outputCompression } : {}),
  },
});

const modalityDetailsFromOpenAIImageTokens = (
  details: { readonly text_tokens?: number; readonly image_tokens?: number } | undefined,
): GeminiGenerateContentModalityTokenCount[] | undefined => {
  if (details === undefined) return undefined;
  const out: GeminiGenerateContentModalityTokenCount[] = [];
  if (typeof details.text_tokens === 'number' && details.text_tokens > 0) {
    out.push({ modality: 'TEXT', tokenCount: details.text_tokens });
  }
  if (typeof details.image_tokens === 'number' && details.image_tokens > 0) {
    out.push({ modality: 'IMAGE', tokenCount: details.image_tokens });
  }
  return out.length > 0 ? out : undefined;
};

export const geminiUsageFromOpenAIImagesUsage = (
  usage: OpenAIImagesUsageEx | undefined,
): GeminiGenerateContentUsageMetadata | undefined => {
  if (usage === undefined) return undefined;
  const promptTokensDetails = modalityDetailsFromOpenAIImageTokens(usage.input_tokens_details);
  const candidatesTokensDetails = modalityDetailsFromOpenAIImageTokens(usage.output_tokens_details);
  const out: GeminiGenerateContentUsageMetadata = {
    ...(typeof usage.input_tokens === 'number' ? { promptTokenCount: usage.input_tokens } : {}),
    ...(typeof usage.output_tokens === 'number' ? { candidatesTokenCount: usage.output_tokens } : {}),
    ...(typeof usage.total_tokens === 'number' ? { totalTokenCount: usage.total_tokens } : {}),
    ...(promptTokensDetails !== undefined ? { promptTokensDetails } : {}),
    ...(candidatesTokensDetails !== undefined ? { candidatesTokensDetails } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const geminiResponseFromOpenAIImagesResult = (
  result: OpenAIImagesResultEx,
  modelVersion: string,
): ImageTranslationResult<GeminiGenerateContentResult> => {
  const mimeType = outputFormatToMime(result.output_format);
  const images = Array.isArray(result.data) ? result.data : [];
  const candidates: GeminiGenerateContentCandidate[] = [];

  for (const [index, item] of images.entries()) {
    if (typeof item.b64_json !== 'string' || item.b64_json.length === 0) continue;
    candidates.push({
      index,
      content: {
        role: 'model',
        parts: [{ inlineData: { mimeType, data: item.b64_json } }],
      },
      finishReason: 'STOP',
    });
  }

  if (candidates.length === 0) {
    return { ok: false, message: 'Image upstream response did not contain inline image data.' };
  }

  const usageMetadata = geminiUsageFromOpenAIImagesUsage(result.usage);
  return {
    ok: true,
    value: {
      modelVersion,
      candidates,
      ...(usageMetadata !== undefined ? { usageMetadata } : {}),
    },
  };
};
