import {
  aspectRatioToStandardSize,
  outputFormatToMime,
  parsePixelDimensions,
  type CanonicalGeneratedImage,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalImageUsage,
  type ImageBackground,
  type ImageOperation,
  type ImageOutputFormat,
  type ImageResponseFormat,
  type ImageTranslationResult,
} from '../canonical.ts';
import {
  sseFrame,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
  OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';

const OPENAI_STANDARD_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536', 'auto']);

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

const parseBackground = (raw: string): ImageTranslationResult<ImageBackground> => {
  switch (raw.trim().toLowerCase()) {
  case 'auto': return { ok: true, value: 'auto' };
  case 'transparent': return { ok: true, value: 'transparent' };
  case 'opaque': return { ok: true, value: 'opaque' };
  default:
    return { ok: false, message: `Unsupported background '${raw}'. Expected 'auto', 'transparent', or 'opaque'.` };
  }
};

const parseOutputFormat = (raw: string): ImageTranslationResult<ImageOutputFormat> => {
  switch (raw.trim().toLowerCase()) {
  case 'png':
  case 'image/png':
    return { ok: true, value: 'png' };
  case 'jpeg':
  case 'jpg':
  case 'image/jpeg':
  case 'image/jpg':
    return { ok: true, value: 'jpeg' };
  case 'webp':
  case 'image/webp':
    return { ok: true, value: 'webp' };
  default:
    return { ok: false, message: `Unsupported output_format '${raw}'. Expected 'png', 'jpeg', or 'webp'.` };
  }
};

const canonicalImageRequestFromOpenAIParams = (
  operation: ImageOperation,
  params: Readonly<Record<string, unknown>>,
  hasMask: boolean,
): ImageTranslationResult<CanonicalImageRequest> => {
  const promptRaw = parseOptionalString(params.prompt, 'prompt');
  if (!promptRaw.ok) return promptRaw;
  const prompt = promptRaw.value?.trim() ?? '';
  if (prompt.length === 0) {
    return { ok: false, message: 'prompt must be a non-empty string.' };
  }

  const nRaw = parseOptionalInteger(params.n, 'n');
  if (!nRaw.ok) return nRaw;
  if (nRaw.value !== undefined && nRaw.value < 1) {
    return { ok: false, message: 'n must be a positive integer.' };
  }

  const responseFormatRaw = parseOptionalString(params.response_format, 'response_format');
  if (!responseFormatRaw.ok) return responseFormatRaw;
  let responseFormat: ImageResponseFormat | undefined;
  if (responseFormatRaw.value !== undefined) {
    const normalized = responseFormatRaw.value.trim().toLowerCase();
    if (normalized !== 'b64_json' && normalized !== 'url') {
      return { ok: false, message: `Unsupported response_format '${responseFormatRaw.value}'.` };
    }
    responseFormat = normalized;
  }

  const streamRaw = parseOptionalBoolean(params.stream, 'stream');
  if (!streamRaw.ok) return streamRaw;

  const sizeRaw = parseOptionalString(params.size, 'size');
  if (!sizeRaw.ok) return sizeRaw;
  let size: string | undefined;
  let echoSize: string | undefined;
  if (sizeRaw.value !== undefined) {
    const trimmed = sizeRaw.value.trim();
    if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
      if (parsePixelDimensions(trimmed) === null) {
        return { ok: false, message: `Unsupported image size '${sizeRaw.value}'. Expected 'auto' or '<width>x<height>'.` };
      }
      size = trimmed;
      echoSize = trimmed;
    } else if (trimmed.toLowerCase() === 'auto') {
      size = 'auto';
    }
  }

  const backgroundRaw = parseOptionalString(params.background, 'background');
  if (!backgroundRaw.ok) return backgroundRaw;
  let background: ImageBackground | undefined;
  if (backgroundRaw.value !== undefined) {
    const parsed = parseBackground(backgroundRaw.value);
    if (!parsed.ok) return parsed;
    background = parsed.value;
  }

  const outputFormatRaw = parseOptionalString(params.output_format, 'output_format');
  if (!outputFormatRaw.ok) return outputFormatRaw;
  let outputFormat: ImageOutputFormat | undefined;
  if (outputFormatRaw.value !== undefined) {
    const parsed = parseOutputFormat(outputFormatRaw.value);
    if (!parsed.ok) return parsed;
    outputFormat = parsed.value;
  }

  const compressionRaw = parseOptionalInteger(params.output_compression, 'output_compression');
  if (!compressionRaw.ok) return compressionRaw;
  if (compressionRaw.value !== undefined && (compressionRaw.value < 0 || compressionRaw.value > 100)) {
    return { ok: false, message: 'output_compression must be an integer between 0 and 100.' };
  }

  const qualityRaw = parseOptionalString(params.quality, 'quality');
  if (!qualityRaw.ok) return qualityRaw;
  const quality = qualityRaw.value !== undefined && qualityRaw.value.trim().toLowerCase() !== 'auto'
    ? qualityRaw.value.trim()
    : undefined;

  const echoBackground = background === 'transparent' || background === 'opaque' ? background : undefined;

  return {
    ok: true,
    value: {
      operation,
      promptSegments: [prompt],
      inputImages: [],
      ...(hasMask ? { hasMask: true } : {}),
      n: nRaw.value ?? 1,
      ...(size !== undefined ? { size } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(compressionRaw.value !== undefined ? { outputCompression: compressionRaw.value } : {}),
      ...(responseFormat !== undefined ? { responseFormat } : {}),
      ...(quality !== undefined ? { quality } : {}),
      stream: streamRaw.value ?? false,
      echoMetadata: {
        ...(echoBackground !== undefined ? { background: echoBackground } : {}),
        ...(outputFormat !== undefined ? { outputFormat } : {}),
        ...(echoSize !== undefined ? { size: echoSize } : {}),
        ...(quality !== undefined ? { quality } : {}),
      },
    },
  };
};

export const canonicalImageRequestFromOpenAIImagesGenerations = (
  payload: OpenAIImagesGenerationsPayload,
): ImageTranslationResult<CanonicalImageRequest> =>
  canonicalImageRequestFromOpenAIParams('generate', payload, false);

export const canonicalImageRequestFromOpenAIImagesEdits = (
  request: OpenAIImagesEditsRequest,
): ImageTranslationResult<CanonicalImageRequest> => {
  if (request.images.length === 0) {
    return { ok: false, message: 'Image edits require at least one input image.' };
  }
  return canonicalImageRequestFromOpenAIParams('edit', request.parameters, request.mask !== undefined);
};

const resolveOpenAISizeFromCanonical = (
  request: CanonicalImageRequest,
): ImageTranslationResult<string | undefined> => {
  if (request.size !== undefined) {
    if (OPENAI_STANDARD_SIZES.has(request.size)) {
      return { ok: true, value: request.size };
    }
    const dims = parsePixelDimensions(request.size);
    if (dims !== null) {
      return aspectRatioToStandardSize(`${dims.width}:${dims.height}`);
    }
    return { ok: false, message: `Unsupported image size '${request.size}'.` };
  }
  if (request.aspectRatio !== undefined) {
    return aspectRatioToStandardSize(request.aspectRatio);
  }
  return { ok: true, value: undefined };
};

const sharedOpenAIImageParameters = (
  request: CanonicalImageRequest,
  prompt: string,
): ImageTranslationResult<Record<string, string | number | boolean>> => {
  const size = resolveOpenAISizeFromCanonical(request);
  if (!size.ok) return size;

  const outputCompression = request.outputCompression !== undefined
    && (request.outputFormat === 'jpeg' || request.outputFormat === 'webp')
    ? request.outputCompression
    : undefined;

  return {
    ok: true,
    value: {
      prompt,
      n: request.n,
      ...(size.value !== undefined ? { size: size.value } : {}),
      ...(request.background !== undefined ? { background: request.background } : {}),
      ...(request.outputFormat !== undefined ? { output_format: request.outputFormat } : {}),
      ...(outputCompression !== undefined ? { output_compression: outputCompression } : {}),
    },
  };
};

export const openAIImagesGenerationsPayloadFromCanonical = (
  request: CanonicalImageRequest,
  prompt: string,
): ImageTranslationResult<OpenAIImagesGenerationsPayload> => {
  const params = sharedOpenAIImageParameters(request, prompt);
  if (!params.ok) return params;
  return {
    ok: true,
    value: params.value as OpenAIImagesGenerationsPayload,
  };
};

export const openAIImagesEditsRequestFromCanonical = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
): ImageTranslationResult<OpenAIImagesEditsRequest> => {
  const params = sharedOpenAIImageParameters(request, prompt);
  if (!params.ok) return params;
  return {
    ok: true,
    value: {
      images: uploadedImages.map(file => ({ type: 'upload' as const, file })),
      parameters: params.value,
    },
  };
};

const canonicalUsageFromOpenAI = (
  usage: OpenAIImagesUsageEx | undefined,
): CanonicalImageUsage | undefined => {
  if (usage === undefined) return undefined;
  const out: CanonicalImageUsage = {
    ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
    ...(typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
    ...(typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
    ...(typeof usage.input_tokens_details?.text_tokens === 'number' ? { inputTextTokens: usage.input_tokens_details.text_tokens } : {}),
    ...(typeof usage.input_tokens_details?.image_tokens === 'number' ? { inputImageTokens: usage.input_tokens_details.image_tokens } : {}),
    ...(typeof usage.output_tokens_details?.text_tokens === 'number' ? { outputTextTokens: usage.output_tokens_details.text_tokens } : {}),
    ...(typeof usage.output_tokens_details?.image_tokens === 'number' ? { outputImageTokens: usage.output_tokens_details.image_tokens } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const canonicalImageResponseFromOpenAIImages = (
  result: OpenAIImagesResultEx,
): ImageTranslationResult<CanonicalImageResponse> => {
  const mimeType = outputFormatToMime(result.output_format);
  const items = Array.isArray(result.data) ? result.data : [];
  const images: CanonicalGeneratedImage[] = [];
  for (const item of items) {
    if (typeof item.b64_json !== 'string' || item.b64_json.length === 0) continue;
    images.push({ mimeType, b64Json: item.b64_json });
  }
  if (images.length === 0) {
    return { ok: false, message: 'Image upstream response did not contain inline image data.' };
  }

  const outputFormat: ImageOutputFormat | undefined = result.output_format === 'png'
    ? 'png'
    : result.output_format === 'jpeg'
      ? 'jpeg'
      : result.output_format === 'webp'
        ? 'webp'
        : undefined;
  const background: 'transparent' | 'opaque' | undefined = result.background === 'transparent'
    ? 'transparent'
    : result.background === 'opaque'
      ? 'opaque'
      : undefined;
  const usage = canonicalUsageFromOpenAI(result.usage);

  return {
    ok: true,
    value: {
      created: result.created,
      images,
      ...(usage !== undefined ? { usage } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(typeof result.size === 'string' ? { size: result.size } : {}),
      ...(typeof result.quality === 'string' ? { quality: result.quality } : {}),
    },
  };
};

const openAIUsageFromCanonical = (
  usage: CanonicalImageUsage | undefined,
): OpenAIImagesUsageEx | undefined => {
  if (usage === undefined) return undefined;
  const hasInputDetails = usage.inputTextTokens !== undefined || usage.inputImageTokens !== undefined;
  const hasOutputDetails = usage.outputTextTokens !== undefined || usage.outputImageTokens !== undefined;
  const out: OpenAIImagesUsageEx = {
    ...(usage.inputTokens !== undefined ? { input_tokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { output_tokens: usage.outputTokens } : {}),
    ...(usage.totalTokens !== undefined ? { total_tokens: usage.totalTokens } : {}),
    ...(hasInputDetails
      ? {
          input_tokens_details: {
            text_tokens: usage.inputTextTokens ?? 0,
            image_tokens: usage.inputImageTokens ?? 0,
          },
        }
      : {}),
    ...(hasOutputDetails
      ? {
          output_tokens_details: {
            text_tokens: usage.outputTextTokens ?? 0,
            image_tokens: usage.outputImageTokens ?? 0,
          },
        }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const openAIImagesResultFromCanonical = (
  response: CanonicalImageResponse,
): ImageTranslationResult<OpenAIImagesResultEx> => {
  if (response.images.length === 0) {
    return { ok: false, message: 'Translated image result did not contain inline image data.' };
  }
  const usage = openAIUsageFromCanonical(response.usage);
  return {
    ok: true,
    value: {
      created: response.created,
      data: response.images.map(image => ({ b64_json: image.b64Json })),
      ...(response.background !== undefined ? { background: response.background } : {}),
      ...(response.outputFormat !== undefined ? { output_format: response.outputFormat } : {}),
      ...(response.size !== undefined ? { size: response.size } : {}),
      ...(response.quality !== undefined ? { quality: response.quality } : {}),
      ...(usage !== undefined ? { usage } : {}),
    },
  };
};

export const openAIImagesCompletedItemFromCanonical = (
  operation: ImageOperation,
  response: CanonicalImageResponse,
): ImageTranslationResult<OpenAIImagesStreamItem> => {
  const first = response.images[0];
  if (first === undefined || first.b64Json.length === 0) {
    return { ok: false, message: 'Translated image result did not contain inline image data.' };
  }
  const type = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const usage = openAIUsageFromCanonical(response.usage);
  const event: OpenAIImagesStreamEvent = {
    type,
    b64_json: first.b64Json,
    created_at: response.created,
    ...(response.background !== undefined ? { background: response.background } : {}),
    ...(response.outputFormat !== undefined ? { output_format: response.outputFormat } : {}),
    ...(response.size !== undefined ? { size: response.size } : {}),
    ...(response.quality !== undefined ? { quality: response.quality } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
  return {
    ok: true,
    value: {
      event,
      frame: sseFrame(JSON.stringify(event), type),
    },
  };
};
