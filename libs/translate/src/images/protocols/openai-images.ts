import { readGeminiGenerateContentErrorBody } from '../../protocols/gemini-generate-content/as-target/error.ts';
import { openaiChatCompletionsErrorFromIR } from '../../protocols/openai-chat-completions/as-source/error.ts';
import {
  mimeToOutputFormat,
  outputFormatToMime,
  parsePixelDimensions,
  type CanonicalGeneratedImage,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalImageSize,
  type CanonicalImageUsage,
  type ImageBackground,
  type ImageOperation,
  type ImageOutputFormat,
  type ImageResponseFormat,
  type ImageTranslationResult,
} from '../canonical.ts';
import {
  sseFrame,
  type OpenAIErrorBodyEx,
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

const OPENAI_STANDARD_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536']);

export interface OpenAIImagesResponseEcho {
  readonly background?: 'transparent' | 'opaque';
  readonly outputFormat?: ImageOutputFormat;
  readonly size?: string;
  readonly quality?: string;
}

export interface ParsedOpenAIImagesRequest {
  readonly request: CanonicalImageRequest;
  readonly prompt: string;
  readonly stream: boolean;
  readonly echo: OpenAIImagesResponseEcho;
}

const openAIStandardSizeForDimensions = (
  width: number,
  height: number,
): '1024x1024' | '1536x1024' | '1024x1536' => {
  if (width === height) return '1024x1024';
  return width > height ? '1536x1024' : '1024x1536';
};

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
  const fromMime = mimeToOutputFormat(raw);
  if (fromMime !== undefined) return { ok: true, value: fromMime };
  switch (raw.trim().toLowerCase()) {
  case 'png':
    return { ok: true, value: 'png' };
  case 'jpeg':
  case 'jpg':
    return { ok: true, value: 'jpeg' };
  case 'webp':
    return { ok: true, value: 'webp' };
  default:
    return { ok: false, message: `Unsupported output_format '${raw}'. Expected 'png', 'jpeg', or 'webp'.` };
  }
};

const canonicalImageRequestFromOpenAIParams = (
  operation: ImageOperation,
  params: Readonly<Record<string, unknown>>,
  hasMask: boolean,
): ImageTranslationResult<ParsedOpenAIImagesRequest> => {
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
  let size: CanonicalImageSize | undefined;
  let echoSize: string | undefined;
  if (sizeRaw.value !== undefined) {
    const trimmed = sizeRaw.value.trim();
    if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
      const dims = parsePixelDimensions(trimmed);
      if (dims === null) {
        return { ok: false, message: `Unsupported image size '${sizeRaw.value}'. Expected 'auto' or '<width>x<height>'.` };
      }
      size = { raw: trimmed, ...dims };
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
      request: {
        operation,
        ...(hasMask ? { hasMask: true } : {}),
        n: nRaw.value ?? 1,
        ...(size !== undefined ? { size } : {}),
        ...(background !== undefined ? { background } : {}),
        ...(outputFormat !== undefined ? { outputFormat } : {}),
        ...(compressionRaw.value !== undefined ? { outputCompression: compressionRaw.value } : {}),
        ...(responseFormat !== undefined ? { responseFormat } : {}),
      },
      prompt,
      stream: streamRaw.value ?? false,
      echo: {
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
): ImageTranslationResult<ParsedOpenAIImagesRequest> =>
  canonicalImageRequestFromOpenAIParams('generate', payload, false);

export const canonicalImageRequestFromOpenAIImagesEdits = (
  request: OpenAIImagesEditsRequest,
): ImageTranslationResult<ParsedOpenAIImagesRequest> => {
  if (request.images.length === 0) {
    return { ok: false, message: 'Image edits require at least one input image.' };
  }
  return canonicalImageRequestFromOpenAIParams('edit', request.parameters, request.mask !== undefined);
};

const resolveOpenAISizeFromCanonical = (
  request: CanonicalImageRequest,
): string | undefined => {
  if (request.size !== undefined) {
    if (request.size === 'auto') return 'auto';
    if (OPENAI_STANDARD_SIZES.has(request.size.raw)) return request.size.raw;
    return openAIStandardSizeForDimensions(request.size.width, request.size.height);
  }
  if (request.aspectRatio !== undefined) {
    return openAIStandardSizeForDimensions(request.aspectRatio.width, request.aspectRatio.height);
  }
  return undefined;
};

const sharedOpenAIImageParameters = (
  request: CanonicalImageRequest,
  prompt: string,
): OpenAIImagesGenerationsPayload => {
  const size = resolveOpenAISizeFromCanonical(request);
  const outputCompression = request.outputCompression !== undefined
    && (request.outputFormat === 'jpeg' || request.outputFormat === 'webp')
    ? request.outputCompression
    : undefined;

  return {
    prompt,
    n: request.n,
    ...(size !== undefined ? { size } : {}),
    ...(request.background !== undefined ? { background: request.background } : {}),
    ...(request.outputFormat !== undefined ? { output_format: request.outputFormat } : {}),
    ...(outputCompression !== undefined ? { output_compression: outputCompression } : {}),
  };
};

export const openAIImagesGenerationsPayloadFromCanonicalImage = (
  request: CanonicalImageRequest,
  prompt: string,
): OpenAIImagesGenerationsPayload =>
  sharedOpenAIImageParameters(request, prompt);

export const openAIImagesEditsRequestFromCanonicalImage = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
): OpenAIImagesEditsRequest => ({
  images: uploadedImages.map(file => ({ type: 'upload' as const, file })),
  parameters: sharedOpenAIImageParameters(request, prompt),
});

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
  const [first, ...rest] = images;
  if (first === undefined) {
    return { ok: false, message: 'Image upstream response did not contain inline image data.' };
  }

  const usage = canonicalUsageFromOpenAI(result.usage);
  return {
    ok: true,
    value: {
      images: [first, ...rest],
      ...(usage !== undefined ? { usage } : {}),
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

export const openAIImagesResultFromCanonicalImage = (
  response: CanonicalImageResponse,
  echo: OpenAIImagesResponseEcho = {},
  created = Math.floor(Date.now() / 1000),
): OpenAIImagesResultEx => {
  const outputFormat = mimeToOutputFormat(response.images[0].mimeType) ?? echo.outputFormat;
  const usage = openAIUsageFromCanonical(response.usage);
  return {
    created,
    data: response.images.map(image => ({ b64_json: image.b64Json })),
    ...(echo.background !== undefined ? { background: echo.background } : {}),
    ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
    ...(echo.size !== undefined ? { size: echo.size } : {}),
    ...(echo.quality !== undefined ? { quality: echo.quality } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
};

export const openAIImagesCompletedItemFromCanonicalImage = (
  operation: ImageOperation,
  response: CanonicalImageResponse,
  echo: OpenAIImagesResponseEcho = {},
  created = Math.floor(Date.now() / 1000),
): OpenAIImagesStreamItem => {
  const first = response.images[0];
  const outputFormat = mimeToOutputFormat(first.mimeType) ?? echo.outputFormat;
  const type = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const usage = openAIUsageFromCanonical(response.usage);
  const event: OpenAIImagesStreamEvent = {
    type,
    b64_json: first.b64Json,
    created_at: created,
    ...(echo.background !== undefined ? { background: echo.background } : {}),
    ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
    ...(echo.size !== undefined ? { size: echo.size } : {}),
    ...(echo.quality !== undefined ? { quality: echo.quality } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
  return {
    event,
    frame: sseFrame(JSON.stringify(event), type),
  };
};

export const translateGeminiGenerateContentErrorToOpenAIImages = (
  status: number,
  body: unknown,
): { readonly status: number; readonly body: OpenAIErrorBodyEx } | undefined => {
  const ir = readGeminiGenerateContentErrorBody(body);
  if (ir === undefined) return undefined;
  return {
    status,
    body: { error: openaiChatCompletionsErrorFromIR(ir) },
  };
};
