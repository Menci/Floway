import { isEqual } from 'es-toolkit';

import type {
  ServerToolHistoryExpansion,
  ServerToolLifecycleEvent,
  ServerToolOutputItem,
  ServerToolRegistration,
  ServerToolSlotResult,
} from './types.ts';
import { sleep } from '../../../../../../shared/sleep.ts';
import type {
  GatewayAuth,
  GatewaySubRequestEntries,
} from '../../../../common/facts.ts';
import type {
  ExternalImageFetcher,
  ExternalImageFetchResult,
} from '../../../../common/lib/external-image-fetcher.ts';
import { createSubRequestServices, type GatewayServices } from '../../../../common/services.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import type { ProducerScope } from '@floway-dev/pipeline';
import { dimensionsFromBytes, type ImageProcessor } from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeHex,
  finiteJsonNumberValue,
  isImageMediaType,
  isJsonObject,
  mediaTypeEssence,
  type JsonObject,
} from '@floway-dev/protocols/common';
import type {
  OpenAIImagesEditsPayload,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import {
  collectOpenAIResponsesToolEntries,
  createRandomOpenAIResponsesItemId,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesFunctionTool,
  type OpenAIResponsesImageGenerationTool,
  type OpenAIResponsesInputImage,
  type OpenAIResponsesInputImageGenerationCall,
  type OpenAIResponsesOutputImageGenerationCall,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError } from '@floway-dev/upstream';

export const SHIM_TOOL_NAME = 'image_generation';
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2';

const IMAGE_ITERATION_CAP = 10;
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 50 * 1024 * 1024;
const RETRY_CAP_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 2;

const ALLOWED_SIZES = new Set(['1024x1024', '1024x1536', '1536x1024', 'auto']);
const ALLOWED_QUALITIES = new Set(['low', 'medium', 'high', 'auto']);
const ALLOWED_BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);
const ALLOWED_OUTPUT_FORMATS = new Set(['png', 'jpeg']);
const ALLOWED_MODERATIONS = new Set(['auto', 'low']);
const ALLOWED_ACTIONS = new Set(['generate', 'edit', 'auto']);
const ALLOWED_INPUT_FIDELITY = new Set(['high', 'low']);

type EditMime = 'image/png' | 'image/jpeg' | 'image/webp';

const EDIT_MIME_ALIASES: Readonly<Record<string, EditMime>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

const editSupportedMime = (mime: string): EditMime | null => {
  const canonical = EDIT_MIME_ALIASES[mime] ?? mime;
  return canonical === 'image/png' || canonical === 'image/jpeg' || canonical === 'image/webp'
    ? canonical
    : null;
};

const editFileExt = (mime: EditMime): string =>
  mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';

const KNOWN_TOOL_FIELDS = new Set([
  'type',
  'model',
  'size',
  'quality',
  'background',
  'output_format',
  'output_compression',
  'moderation',
  'partial_images',
  'input_fidelity',
  'input_image_mask',
  'action',
]);

export const isHostedImageGenerationTool = (tool: OpenAIResponsesTool): tool is OpenAIResponsesImageGenerationTool =>
  tool.type === 'image_generation';

export const recognizeImageGenerationTool = (raw: OpenAIResponsesTool): OpenAIResponsesImageGenerationTool | undefined =>
  isHostedImageGenerationTool(raw) ? raw : undefined;

interface ImageSource {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
}

interface PreparedImageSource extends ImageSource {
  readonly mimeType: EditMime;
}

interface RemoteImageSource {
  readonly wireUrl: string;
  readonly invalidUrlParam: string;
  readonly afterMaterializationError?: PrepareConfigError;
}

type ImageSourceReference = ImageSource | RemoteImageSource;

const isRemoteImageSource = (source: ImageSourceReference): source is RemoteImageSource =>
  'wireUrl' in source;

const toDigestBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);

const prepareEditSources = async (
  sources: readonly ImageSource[],
  imageProcessor: ImageProcessor | undefined,
): Promise<readonly PreparedImageSource[]> => {
  const keyBySource = new Map<ImageSource, Promise<string>>();
  const preparedByContent = new Map<string, Promise<PreparedImageSource>>();
  return await Promise.all(sources.map(async source => {
    const mimeType = editSupportedMime(source.mimeType);
    if (mimeType !== null) return { bytes: source.bytes, mimeType };

    if (imageProcessor === undefined) {
      throw new Error('Image processor service is required to transcode non-PNG/JPEG/WebP image edit inputs.');
    }

    let keyPromise = keyBySource.get(source);
    if (keyPromise === undefined) {
      keyPromise = crypto.subtle.digest('SHA-256', toDigestBuffer(source.bytes)).then(buffer => {
        const digest = encodeHex(new Uint8Array(buffer));
        return `${source.mimeType}\u0000${digest}`;
      });
      keyBySource.set(source, keyPromise);
    }
    const key = await keyPromise;

    let prepared = preparedByContent.get(key);
    if (prepared === undefined) {
      // Native OpenAI Responses accepts formats such as GIF through multimodal
      // preprocessing, while `/images/edits` accepts only PNG/JPEG/WebP.
      // https://github.com/openai/openai-node/blob/ec2f57fd0d66e94782656b986d7b3eb03225369c/src/resources/images.ts#L560-L572
      prepared = imageProcessor.compressToWebp(source.bytes, null).then(encoded => ({
        bytes: encoded,
        mimeType: 'image/webp' as const,
      }));
      preparedByContent.set(key, prepared);
    }
    return await prepared;
  }));
};

const decodeInlineImage = (
  imageUrl: string,
  fallbackMime = 'image/png',
  cache?: Map<string, ImageSource | null>,
): ImageSource | null => {
  const dataUrlMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(imageUrl);
  let payload: string;
  let mimeType: string;
  if (dataUrlMatch === null) {
    if (/^https?:\/\//i.test(imageUrl)) return null;
    payload = imageUrl;
    mimeType = fallbackMime;
  } else {
    if (dataUrlMatch[2] === undefined) return null;
    payload = dataUrlMatch[3]!;
    mimeType = dataUrlMatch[1] ?? fallbackMime;
  }

  const cacheKey = `${mimeType}\u0000${payload}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey) ?? null;

  let decoded: ImageSource | null;
  try {
    decoded = { bytes: decodeForgivingBase64(payload), mimeType };
  } catch {
    decoded = null;
  }
  cache?.set(cacheKey, decoded);
  return decoded;
};

type InputImageDecodeResult =
  | { readonly ok: true; readonly source: ImageSource }
  | {
    readonly ok: false;
    readonly reason: 'invalid_format' | 'missing_base64_separator' | 'unsupported_mime' | 'invalid_base64';
    readonly mimeType?: string;
  };

const decodeInputImageDataUrl = (
  imageUrl: string,
  decodedSources: Map<string, ImageSource | null>,
): InputImageDecodeResult => {
  const dataUrlMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(imageUrl);
  if (dataUrlMatch === null) return { ok: false, reason: 'invalid_format' };

  const suppliedMimeType = dataUrlMatch[1] ?? '';
  const mimeType = mediaTypeEssence(suppliedMimeType);
  if (!isImageMediaType(mimeType) || mimeType === null) {
    return { ok: false, reason: 'unsupported_mime', mimeType: suppliedMimeType };
  }
  if (dataUrlMatch[2] === undefined) return { ok: false, reason: 'missing_base64_separator' };

  const payload = dataUrlMatch[3]!;
  const cacheKey = `${mimeType}\u0000${payload}`;
  if (decodedSources.has(cacheKey)) {
    const source = decodedSources.get(cacheKey);
    return source === null || source === undefined
      ? { ok: false, reason: 'invalid_base64' }
      : { ok: true, source };
  }

  try {
    const source: ImageSource = { bytes: decodeForgivingBase64(payload), mimeType };
    decodedSources.set(cacheKey, source);
    return { ok: true, source };
  } catch {
    decodedSources.set(cacheKey, null);
    return { ok: false, reason: 'invalid_base64' };
  }
};

export interface ImageGenerationConfig {
  readonly model: string;
  readonly size?: string;
  readonly quality?: string;
  readonly output_format?: 'png' | 'jpeg';
  readonly background?: 'transparent' | 'opaque' | 'auto';
  readonly moderation?: 'auto' | 'low';
  readonly output_compression?: number;
  readonly partial_images?: number;
  readonly input_fidelity?: 'high' | 'low';
  readonly mask?: ImageSourceReference;
  readonly action: 'generate' | 'edit' | 'auto';
}

type MaterializedImageGenerationConfig = Omit<ImageGenerationConfig, 'mask'> & { readonly mask?: ImageSource };

const prepareEditRequest = async (
  sources: readonly ImageSource[],
  config: MaterializedImageGenerationConfig,
  imageProcessor: ImageProcessor | undefined,
): Promise<{ readonly sources: readonly PreparedImageSource[]; readonly mask?: PreparedImageSource }> => {
  const originals = [...sources];
  if (config.mask !== undefined && !originals.includes(config.mask)) originals.push(config.mask);
  const prepared = await prepareEditSources(originals, imageProcessor);
  const bySource = new Map<ImageSource, PreparedImageSource>();
  for (const [index, source] of originals.entries()) {
    const wireSource = prepared[index];
    if (wireSource === undefined) throw new Error('Missing prepared image edit source');
    bySource.set(source, wireSource);
  }
  const wireSources = sources.map(source => {
    const wireSource = bySource.get(source);
    if (wireSource === undefined) throw new Error('Missing prepared image edit source');
    return wireSource;
  });
  if (config.mask === undefined) return { sources: wireSources };
  const mask = bySource.get(config.mask);
  if (mask === undefined) throw new Error('Missing prepared image edit mask');
  return { sources: wireSources, mask };
};

interface PrepareConfigError {
  readonly message: string;
  readonly param: string;
  readonly code: 'unknown_parameter' | 'invalid_value' | 'integer_below_min_value' | 'integer_above_max_value' | 'unsupported_image_source';
}

type PrepareConfigResult =
  | { readonly ok: true; readonly config: ImageGenerationConfig }
  | { readonly ok: false; readonly error: PrepareConfigError };

const invalidValue = (param: string, value: unknown, allowed: Iterable<string>): PrepareConfigError => ({
  message: `Invalid value: ${JSON.stringify(value)}. Supported values are: ${[...allowed].map(v => `'${v}'`).join(', ')}.`,
  param,
  code: 'invalid_value',
});

const integerInRange = (
  value: unknown,
  param: string,
  min: number,
  max: number,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: PrepareConfigError } => {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  const numeric = finiteJsonNumberValue(value);
  if (numeric === undefined || !Number.isInteger(numeric)) {
    return {
      ok: false,
      error: {
        message: `Invalid value: ${JSON.stringify(value)}. Expected an integer in [${min}, ${max}].`,
        param,
        code: 'invalid_value',
      },
    };
  }
  if (numeric < min) {
    return {
      ok: false,
      error: {
        message: `Invalid value: ${numeric}. Expected an integer >= ${min}.`,
        param,
        code: 'integer_below_min_value',
      },
    };
  }
  if (numeric > max) {
    return {
      ok: false,
      error: {
        message: `Invalid value: ${numeric}. Expected an integer <= ${max}.`,
        param,
        code: 'integer_above_max_value',
      },
    };
  }
  return { ok: true, value: numeric };
};

// https://developers.openai.com/api/docs/guides/tools-image-generation
const validateHostedImageGenerationEntry = (
  tool: OpenAIResponsesImageGenerationTool,
  toolPath: string,
): PrepareConfigResult => {
  const path = (field: string): string => `${toolPath}.${field}`;

  for (const key of Object.keys(tool)) {
    if (!KNOWN_TOOL_FIELDS.has(key) && (tool as Record<string, unknown>)[key] !== undefined) {
      return { ok: false, error: { message: `Unknown parameter: '${path(key)}'.`, param: path(key), code: 'unknown_parameter' } };
    }
  }

  const modelRaw = tool.model;
  if (modelRaw !== undefined && modelRaw !== null && (typeof modelRaw !== 'string' || modelRaw.length === 0)) {
    return {
      ok: false,
      error: {
        message: `Invalid value: ${JSON.stringify(modelRaw)}. Expected a non-empty model id.`,
        param: path('model'),
        code: 'invalid_value',
      },
    };
  }
  const size = tool.size;
  if (size !== undefined && size !== null && (typeof size !== 'string' || !ALLOWED_SIZES.has(size))) {
    return { ok: false, error: invalidValue(path('size'), size, ALLOWED_SIZES) };
  }
  const quality = tool.quality;
  if (quality !== undefined && quality !== null && (typeof quality !== 'string' || !ALLOWED_QUALITIES.has(quality))) {
    return { ok: false, error: invalidValue(path('quality'), quality, ALLOWED_QUALITIES) };
  }
  const background = tool.background;
  if (background !== undefined && background !== null && (typeof background !== 'string' || !ALLOWED_BACKGROUNDS.has(background))) {
    return { ok: false, error: invalidValue(path('background'), background, ALLOWED_BACKGROUNDS) };
  }
  const outputFormat = tool.output_format;
  if (outputFormat !== undefined && outputFormat !== null && (typeof outputFormat !== 'string' || !ALLOWED_OUTPUT_FORMATS.has(outputFormat))) {
    return { ok: false, error: invalidValue(path('output_format'), outputFormat, ALLOWED_OUTPUT_FORMATS) };
  }
  const moderation = tool.moderation;
  if (moderation !== undefined && moderation !== null && (typeof moderation !== 'string' || !ALLOWED_MODERATIONS.has(moderation))) {
    return { ok: false, error: invalidValue(path('moderation'), moderation, ALLOWED_MODERATIONS) };
  }
  const action = tool.action;
  if (action !== undefined && action !== null && (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action))) {
    return { ok: false, error: invalidValue(path('action'), action, ALLOWED_ACTIONS) };
  }
  const inputFidelity = tool.input_fidelity;
  if (inputFidelity !== undefined && inputFidelity !== null && (typeof inputFidelity !== 'string' || !ALLOWED_INPUT_FIDELITY.has(inputFidelity))) {
    return { ok: false, error: invalidValue(path('input_fidelity'), inputFidelity, ALLOWED_INPUT_FIDELITY) };
  }
  const compression = integerInRange(tool.output_compression, path('output_compression'), 0, 100);
  if (!compression.ok) return compression;
  const partialImages = integerInRange(tool.partial_images, path('partial_images'), 0, 3);
  if (!partialImages.ok) return partialImages;

  const maskField = tool.input_image_mask;
  let mask: ImageSourceReference | undefined;
  if (maskField !== undefined && maskField !== null) {
    if (typeof maskField !== 'object' || Array.isArray(maskField)) {
      return { ok: false, error: invalidValue(path('input_image_mask'), maskField, ['{ image_url }']) };
    }
    const maskInput = maskField as { image_url?: unknown; file_id?: unknown };
    const fileIdError: PrepareConfigError | null = typeof maskInput.file_id === 'string' && maskInput.file_id.length > 0
      ? {
          message: 'Floway cannot resolve input_image_mask.file_id; remove file_id and provide image_url alone.',
          param: path('input_image_mask.file_id'),
          code: 'unsupported_image_source',
        }
      : null;
    const maskUrl = maskInput.image_url;
    if (typeof maskUrl !== 'string' || maskUrl.length === 0) {
      if (fileIdError !== null) return { ok: false, error: fileIdError };
      return {
        ok: false,
        error: invalidValue(path('input_image_mask'), maskField, ['{ image_url }']),
      };
    }
    if (/^https?:\/\//i.test(maskUrl)) {
      mask = {
        wireUrl: maskUrl,
        invalidUrlParam: path('input_image_mask.image_url'),
        ...(fileIdError === null ? {} : { afterMaterializationError: fileIdError }),
      };
    } else {
      const decodedMask = decodeInlineImage(maskUrl);
      if (decodedMask === null) {
        return {
          ok: false,
          error: {
            message: 'image_generation input_image_mask.image_url must contain valid base64 image data.',
            param: path('input_image_mask.image_url'),
            code: 'invalid_value',
          },
        };
      }
      mask = decodedMask;
      if (fileIdError !== null) return { ok: false, error: fileIdError };
    }
  }

  return {
    ok: true,
    config: {
      model: typeof modelRaw === 'string' && modelRaw.length > 0 ? modelRaw : DEFAULT_IMAGE_MODEL,
      ...(typeof size === 'string' ? { size } : {}),
      ...(typeof quality === 'string' ? { quality } : {}),
      ...(typeof outputFormat === 'string' ? { output_format: outputFormat as 'png' | 'jpeg' } : {}),
      ...(typeof background === 'string' ? { background: background as NonNullable<ImageGenerationConfig['background']> } : {}),
      ...(typeof moderation === 'string' ? { moderation: moderation as 'auto' | 'low' } : {}),
      ...(compression.value !== undefined ? { output_compression: compression.value } : {}),
      ...(partialImages.value !== undefined ? { partial_images: partialImages.value } : {}),
      ...(typeof inputFidelity === 'string' ? { input_fidelity: inputFidelity as 'high' | 'low' } : {}),
      ...(mask !== undefined ? { mask } : {}),
      action: (typeof action === 'string' ? action : 'auto') as ImageGenerationConfig['action'],
    },
  };
};

export const prepareImageGenerationConfig = (
  tools: readonly OpenAIResponsesTool[],
  paths: readonly string[] = tools.map((_, index) => `tools[${index}]`),
): PrepareConfigResult => {
  let config: ImageGenerationConfig | undefined;
  for (const [index, tool] of tools.entries()) {
    if (!isHostedImageGenerationTool(tool)) continue;
    const validated = validateHostedImageGenerationEntry(tool, paths[index]!);
    if (!validated.ok) return validated;
    config = validated.config;
  }
  if (config === undefined) {
    return {
      ok: false,
      error: { message: 'No image_generation tool present.', param: 'tools', code: 'unknown_parameter' },
    };
  }
  return { ok: true, config };
};

export const buildImageGenerationFunctionTool = (
  _canonical: OpenAIResponsesImageGenerationTool,
  name: string,
): OpenAIResponsesFunctionTool => ({
  type: 'function',
  name,
  description:
    'Generate an image from a text description, or edit an attached image per instructions. '
    + 'Use it whenever the user asks for a picture, drawing, illustration, photo, diagram, or any visual, '
    + 'or wants to modify an attached image. Generate directly without asking for confirmation, '
    + 'and do not describe or comment on the image after generating it.',
  parameters: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Detailed description of the image to generate or the edit to perform.' },
    },
    required: [],
    additionalProperties: false,
  },
  strict: false,
});

export const synthesizeImageGenerationCallId = (): string =>
  createRandomOpenAIResponsesItemId('image_generation_call');

interface InputImageEntry {
  readonly image: OpenAIResponsesInputImage;
  readonly path: string;
}

const inputImagesOf = (item: CanonicalOpenAIResponsesInputItem, inputIndex: number): InputImageEntry[] => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  if (!Array.isArray(content)) return [];
  const field = item.type === 'message' ? 'content' : 'output';
  return content.flatMap((block, contentIndex) => block.type === 'input_image'
    ? [{ image: block, path: `input[${inputIndex}].${field}[${contentIndex}]` }]
    : []);
};

interface ImageOperationError {
  readonly message: string;
  readonly errorType: string;
  readonly param: string | null;
  readonly code: string | null;
}

type RemoteImageFailure =
  | Exclude<ExternalImageFetchResult, { type: 'success' }>
  | { readonly type: 'invalid-image' }
  | { readonly type: 'aggregate-too-large' };

const INVALID_REMOTE_IMAGE_MESSAGE = "The image data you provided does not represent a valid image. Please check your input and try again with one of the supported image formats: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].";
const REMOTE_IMAGE_TIMEOUT_MESSAGE = 'Unable to download content from the provided URL before the timeout. Check that the URL is publicly accessible and responds promptly, or upload the file and provide a file_id instead.';
const REMOTE_MASK_ERROR: ImageOperationError = {
  message: 'There was an issue with your request. Please check your inputs and try again',
  errorType: 'invalid_request_error',
  param: null,
  code: null,
};

const invalidRemoteUrlError = (param: string): ImageOperationError => ({
  message: `Invalid '${param}'. Expected a valid URL, but got a value with an invalid format.`,
  errorType: 'invalid_request_error',
  param,
  code: 'invalid_value',
});

const remoteInputError = (source: RemoteImageSource, failure: RemoteImageFailure): ImageOperationError => {
  if (failure.type === 'invalid-url') return invalidRemoteUrlError(source.invalidUrlParam);
  if (failure.type === 'invalid-image' || failure.type === 'empty-body') {
    return {
      message: INVALID_REMOTE_IMAGE_MESSAGE,
      errorType: 'invalid_request_error',
      param: 'input',
      code: 'invalid_value',
    };
  }
  if (failure.type === 'timeout') {
    return {
      message: REMOTE_IMAGE_TIMEOUT_MESSAGE,
      errorType: 'invalid_request_error',
      param: 'url',
      code: 'invalid_value',
    };
  }
  const status = failure.type === 'http-error' || failure.type === 'invalid-redirect'
    ? failure.status
    : undefined;
  return {
    message: status === undefined
      ? 'Error while downloading file.'
      : `Error while downloading file. Upstream status code: ${status}.`,
    errorType: 'invalid_request_error',
    param: 'url',
    code: 'invalid_value',
  };
};

const supportedImageMimeFromBytes = (bytes: Uint8Array): string | null => {
  if (dimensionsFromBytes(bytes) === null) return null;
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const signature = String.fromCharCode(...bytes.subarray(0, 6));
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  ) return 'image/webp';
  return null;
};

const createRemoteImageMaterializer = (
  fetchImage: ExternalImageFetcher,
  requestSignal: AbortSignal,
) => {
  const materialized = new Map<string, ImageSource>();
  const materializedByData = new Map<Uint8Array, ImageSource>();
  let materializedBytes = 0;

  const materialize = async (source: RemoteImageSource): Promise<
    { readonly ok: true; readonly source: ImageSource } | { readonly ok: false; readonly failure: RemoteImageFailure }
  > => {
    const fetched = await fetchImage(source.wireUrl, requestSignal);
    if (fetched.type !== 'success') return { ok: false, failure: fetched };

    const cached = materializedByData.get(fetched.data);
    if (cached !== undefined) return { ok: true, source: cached };

    const mimeType = supportedImageMimeFromBytes(fetched.data);
    if (mimeType === null) return { ok: false, failure: { type: 'invalid-image' } };
    if (materializedBytes + fetched.data.byteLength > MAX_REMOTE_IMAGE_TOTAL_BYTES) {
      return { ok: false, failure: { type: 'aggregate-too-large' } };
    }

    materializedBytes += fetched.data.byteLength;
    const result: ImageSource = { bytes: fetched.data, mimeType };
    materializedByData.set(fetched.data, result);
    return { ok: true, source: result };
  };

  return {
    inputs: async (sources: readonly RemoteImageSource[]): Promise<
      { readonly ok: true } | { readonly ok: false; readonly error: ImageOperationError } | { readonly aborted: true }
    > => {
      for (const source of sources) {
        if (requestSignal.aborted) return { aborted: true };
        const result = await materialize(source);
        if (requestSignal.aborted) return { aborted: true };
        if (!result.ok) return { ok: false, error: remoteInputError(source, result.failure) };
        materialized.set(source.wireUrl, result.source);
      }
      return { ok: true };
    },
    mask: async (source: RemoteImageSource): Promise<
      { readonly ok: true; readonly source: ImageSource } | { readonly ok: false; readonly error: ImageOperationError } | { readonly aborted: true }
    > => {
      if (requestSignal.aborted) return { aborted: true };
      const result = await materialize(source);
      if (requestSignal.aborted) return { aborted: true };
      if (!result.ok) {
        return {
          ok: false,
          error: result.failure.type === 'invalid-url'
            ? invalidRemoteUrlError(source.invalidUrlParam)
            : REMOTE_MASK_ERROR,
        };
      }
      materialized.set(source.wireUrl, result.source);
      return { ok: true, source: result.source };
    },
    cached: (source: RemoteImageSource): ImageSource => {
      const result = materialized.get(source.wireUrl);
      if (result === undefined) {
        throw new Error('image_generation live source invariant violated after request validation: remote image URL was not materialized');
      }
      return result;
    },
  };
};

type ImageSourceIssue =
  | { readonly kind: 'native'; readonly error: ImageOperationError }
  | { readonly kind: 'gateway'; readonly error: ImageOperationError }
  | { readonly kind: 'invariant'; readonly message: string };

const inputImageDecodeError = (
  path: string,
  failure: Exclude<InputImageDecodeResult, { ok: true }>,
): ImageOperationError => {
  if (failure.reason === 'invalid_format') return invalidRemoteUrlError(path);
  const expected = `Invalid '${path}'. Expected a base64-encoded data URL with an image MIME type (e.g. 'data:image/png;base64,aW1nIGJ5dGVzIGhlcmU=')`;
  const detail = failure.reason === 'missing_base64_separator'
    ? "a value without the ';base64' separator."
    : failure.reason === 'unsupported_mime'
      ? `unsupported MIME type '${failure.mimeType ?? ''}'.`
      : 'an invalid base64-encoded value.';
  return {
    message: `${expected}, but got ${detail}`,
    errorType: 'invalid_request_error',
    param: path,
    code: 'invalid_value',
  };
};

interface ImageSourceInspection {
  readonly sources: readonly ImageSourceReference[];
  readonly issue?: ImageSourceIssue;
}

const inspectImageSourcesWithCache = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
  decodedSources: Map<string, ImageSource | null>,
): ImageSourceInspection => {
  const sources: ImageSourceReference[] = [];
  let issue: ImageSourceIssue | undefined;
  for (const [inputIndex, item] of input.entries()) {
    for (const { image, path } of inputImagesOf(item, inputIndex)) {
      const imageUrl = typeof image.image_url === 'string' && image.image_url.length > 0 ? image.image_url : null;
      const fileId = typeof image.file_id === 'string' && image.file_id.length > 0 ? image.file_id : null;
      if (imageUrl !== null && fileId !== null) {
        return {
          sources,
          issue: {
            kind: 'native',
            error: {
              message: `Mutually exclusive parameters: '${path}'. Ensure you are only providing one of: 'file_id' or 'image_url'.`,
              errorType: 'invalid_request_error',
              param: path,
              code: 'mutually_exclusive_parameters',
            },
          },
        };
      }
      if (imageUrl !== null) {
        if (/^https?:\/\//i.test(imageUrl)) {
          sources.push({ wireUrl: imageUrl, invalidUrlParam: `${path}.image_url` });
          continue;
        }
        const decoded = decodeInputImageDataUrl(imageUrl, decodedSources);
        if (!decoded.ok) {
          return {
            sources,
            issue: { kind: 'native', error: inputImageDecodeError(`${path}.image_url`, decoded) },
          };
        }
        sources.push(decoded.source);
        continue;
      }
      if (fileId !== null) {
        issue ??= {
          kind: 'gateway',
          error: {
            message: "Floway cannot use file IDs as edit sources; provide an inline image data URL or set image_generation.action to 'generate'.",
            errorType: 'invalid_request_error',
            param: `${path}.file_id`,
            code: 'unsupported_image_source',
          },
        };
      } else {
        return {
          sources,
          issue: {
            kind: 'native',
            error: {
              message: `Missing mutually exclusive parameters: '${path}'. Ensure you are providing exactly one of: 'file_id' or 'image_url'.`,
              errorType: 'invalid_request_error',
              param: path,
              code: 'missing_mutually_exclusive_parameters',
            },
          },
        };
      }
    }
    if (item.type === 'image_generation_call' && typeof item.result === 'string' && item.result.length > 0) {
      const fallbackMime = item.output_format === 'jpeg' ? 'image/jpeg' : 'image/png';
      const decoded = decodeInlineImage(item.result, fallbackMime, decodedSources);
      if (decoded === null) {
        return {
          sources,
          issue: {
            kind: 'invariant',
            message: `Stored image_generation_call at input[${inputIndex}] contains invalid result bytes.`,
          },
        };
      }
      sources.push(decoded);
    }
  }
  return { sources, ...(issue === undefined ? {} : { issue }) };
};

const createImageSourceInspector = (): ((input: readonly CanonicalOpenAIResponsesInputItem[]) => ImageSourceInspection) => {
  const decodedSources = new Map<string, ImageSource | null>();
  return input => inspectImageSourcesWithCache(input, decodedSources);
};

type ImageOperation =
  | { readonly ok: true; readonly action: 'generate' | 'edit'; readonly sources: readonly ImageSourceReference[] }
  | { readonly ok: false; readonly error: ImageOperationError };

export const resolveImageOperation = (
  config: ImageGenerationConfig,
  inspection: ImageSourceInspection,
): ImageOperation => {
  const { sources, issue } = inspection;
  if (issue?.kind === 'native') return { ok: false, error: issue.error };
  if (issue?.kind === 'invariant') throw new Error(issue.message);
  if (issue?.kind === 'gateway' && config.action !== 'generate') return { ok: false, error: issue.error };

  const hasEditContext = sources.length > 0 || config.mask !== undefined;
  const action = config.action === 'edit' || (config.action === 'auto' && hasEditContext)
    ? 'edit'
    : 'generate';

  if (config.action === 'edit' && !hasEditContext) {
    return {
      ok: false,
      error: {
        message: "ImageGenTool action 'edit' requires an image, mask, or previous context",
        errorType: 'image_generation_user_error',
        param: 'input',
        code: null,
      },
    };
  }

  const editSources = action === 'edit' && sources.length === 0 && config.mask !== undefined
    ? [config.mask]
    : sources;
  return { ok: true, action, sources: action === 'edit' ? editSources : [] };
};

interface ImageError {
  readonly type: string;
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

interface EchoFields {
  output_format?: 'png' | 'jpeg';
  quality?: 'low' | 'medium' | 'high';
  background?: 'transparent' | 'opaque';
  size?: string;
}

export type ImageOutcome =
  | { readonly ok: true; readonly b64: string; readonly echo: EchoFields }
  | { readonly ok: false; readonly error: ImageError };

const extractEcho = (source: unknown): EchoFields => {
  if (source === null || typeof source !== 'object') return {};
  const s = source as Record<string, unknown>;
  const echo: EchoFields = {};
  if (s.output_format === 'png' || s.output_format === 'jpeg') echo.output_format = s.output_format;
  if (s.quality === 'low' || s.quality === 'medium' || s.quality === 'high') echo.quality = s.quality;
  if (s.background === 'transparent' || s.background === 'opaque') echo.background = s.background;
  if (typeof s.size === 'string') echo.size = s.size;
  return echo;
};

const RETRYABLE_IMAGE_ERROR_CODES = new Set([
  'EngineOverloaded',
  'server_error',
  'image_generation_server_error',
  'image_generation_failed',
]);

const isRetryableImageError = (code: string, type?: string): boolean =>
  RETRYABLE_IMAGE_ERROR_CODES.has(code) || (type !== undefined && RETRYABLE_IMAGE_ERROR_CODES.has(type));

const imageErrorFromProtocolError = (error: ProtocolError, status: number): ImageError => {
  const details = typeof error.body === 'string'
    ? (() => {
        try {
          const parsed = JSON.parse(error.body) as unknown;
          return isJsonObject(parsed) && isJsonObject(parsed.error) ? parsed.error : undefined;
        } catch {
          return undefined;
        }
      })()
    : isJsonObject(error.body)
      ? (isJsonObject(error.body.error) ? error.body.error : error.body)
      : undefined;

  const errType = typeof details?.type === 'string' ? details.type : 'image_generation_error';
  const rawCode = typeof details?.code === 'string' ? details.code : undefined;
  const code = rawCode
    ?? (error.source === 'local' && status === 404
      ? 'model_not_found'
      : error.source === 'local' && status === 400
        ? 'model_not_supported'
        : `upstream_${status}`);
  const message = typeof details?.message === 'string'
    ? details.message
    : `Image backend returned HTTP ${status}`;
  return {
    type: errType,
    code,
    message,
    retryable: isRetryableImageError(code, errType),
  };
};

// https://github.com/openai/openai-python/blob/d76d8c11c1da9f97aa8a0aaee8ccd44d2bc8f5e7/src/openai/_base_client.py#L789
export const parseRetryAfterHeadersMs = (headers: HttpHeaders | undefined): number | null => {
  if (headers === undefined) return null;
  for (const name of ['retry-after-ms', 'x-ms-retry-after-ms']) {
    const raw = getHeader(headers, name);
    if (raw === undefined) continue;
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ra = getHeader(headers, 'retry-after');
  if (ra !== undefined) {
    const seconds = Number(ra);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const httpDateMs = Date.parse(ra);
    if (!Number.isNaN(httpDateMs)) {
      const delta = httpDateMs - Date.now();
      if (delta > 0) return delta;
    }
  }
  return null;
};

const buildGenerationsPayload = (
  prompt: string,
  config: ImageGenerationConfig,
  stream: boolean,
): OpenAIImagesGenerationsPayload => ({
  model: config.model,
  prompt,
  n: 1,
  ...(config.size !== undefined ? { size: config.size } : {}),
  ...(config.quality !== undefined ? { quality: config.quality } : {}),
  ...(config.output_format !== undefined ? { output_format: config.output_format } : {}),
  ...(config.background !== undefined ? { background: config.background } : {}),
  ...(config.moderation !== undefined ? { moderation: config.moderation } : {}),
  ...(config.output_compression !== undefined ? { output_compression: config.output_compression } : {}),
  ...(stream ? { stream: true, partial_images: config.partial_images } : {}),
});

const buildEditsPayload = (
  prompt: string,
  config: ImageGenerationConfig,
  sources: readonly PreparedImageSource[],
  mask: PreparedImageSource | undefined,
  stream: boolean,
): OpenAIImagesEditsPayload => {
  const parameters: JsonObject = {
    model: config.model,
    prompt,
    n: 1,
    ...(config.size === undefined ? {} : { size: config.size }),
    ...(config.quality === undefined ? {} : { quality: config.quality }),
    ...(config.output_format === undefined ? {} : { output_format: config.output_format }),
    ...(config.background === undefined ? {} : { background: config.background }),
    ...(config.moderation === undefined ? {} : { moderation: config.moderation }),
    ...(config.output_compression === undefined ? {} : { output_compression: config.output_compression }),
    ...(config.input_fidelity === undefined ? {} : { input_fidelity: config.input_fidelity }),
    ...(stream && config.partial_images !== undefined ? { stream: true, partial_images: config.partial_images } : {}),
  };
  const images = sources.map((source, index) => ({
    type: 'upload' as const,
    file: {
      name: `image_${index}.${editFileExt(source.mimeType)}`,
      mediaType: source.mimeType,
      bytes: source.bytes,
    },
  }));
  return {
    images,
    ...(mask === undefined
      ? {}
      : {
          mask: {
            type: 'upload' as const,
            file: {
              name: `mask.${editFileExt(mask.mimeType)}`,
              mediaType: mask.mimeType,
              bytes: mask.bytes,
            },
          },
        }),
    parameters,
  };
};

const imageReplayInputs = (
  item: Pick<OpenAIResponsesInputImageGenerationCall, 'action' | 'revised_prompt' | 'size' | 'quality' | 'output_format' | 'background'>,
) => ({
  action: item.action,
  revised_prompt: item.revised_prompt,
  size: item.size,
  quality: item.quality,
  output_format: item.output_format,
  background: item.background,
});

export const imageTerminal = (
  prompt: string,
  action: 'generate' | 'edit',
  outcome: ImageOutcome,
): ServerToolSlotResult => {
  if (!outcome.ok) {
    const item: ServerToolOutputItem & Omit<OpenAIResponsesOutputImageGenerationCall, 'id'> = {
      type: 'image_generation_call',
      status: 'failed',
      result: null,
      revised_prompt: prompt,
      error: {
        message: outcome.error.message,
        code: outcome.error.code,
        type: outcome.error.type,
        param: null,
      },
    };
    return { item, endEvents: [], replayData: imageReplayInputs(item) };
  }

  const item: ServerToolOutputItem & Omit<OpenAIResponsesOutputImageGenerationCall, 'id'> = {
    type: 'image_generation_call',
    status: 'completed',
    action,
    result: outcome.b64,
    revised_prompt: prompt,
    ...outcome.echo,
  };
  return {
    item,
    endEvents: [{ type: 'response.image_generation_call.completed' }],
    replayData: imageReplayInputs(item),
  };
};

interface ShimState {
  readonly config: MaterializedImageGenerationConfig;
  readonly auth: GatewayAuth;
  readonly subRequests: GatewaySubRequestEntries;
  imageDispatchCount: number;
}

const extractB64FromResult = (value: JsonObject): string | null => {
  const data = value.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const first = data[0];
  if (!isJsonObject(first)) return null;
  return typeof first.b64_json === 'string' ? first.b64_json : null;
};

const streamImageGeneration = (
  prompt: string,
  action: 'generate' | 'edit',
  isEdit: boolean,
  sources: readonly ImageSource[],
  state: ShimState,
) => async function* (
  producer: ProducerScope<GatewayServices>,
): AsyncGenerator<ServerToolLifecycleEvent, ServerToolSlotResult> {
  const wantsPartials = (state.config.partial_images ?? 0) > 0;
  let editPayload: OpenAIImagesEditsPayload | null = null;
  if (isEdit) {
    const prepared = await prepareEditRequest(sources, state.config, producer.services.imageProcessor);
    editPayload = buildEditsPayload(prompt, state.config, prepared.sources, prepared.mask, wantsPartials);
  }
  const generationsPayload = editPayload === null
    ? buildGenerationsPayload(prompt, state.config, wantsPartials)
    : null;

  const abortedTerminal = () => imageTerminal(prompt, action, {
    ok: false,
    error: {
      type: 'image_generation_error',
      code: 'cancelled',
      message: 'Image generation aborted.',
      retryable: false,
    },
  });

  for (let retry = 0; ; retry++) {
    if (producer.signal.aborted) {
      return abortedTerminal();
    }

    const subServices = createSubRequestServices(producer.services);
    const call = editPayload !== null
      ? producer.run(
          state.subRequests.imageEdits,
          {
            'http.headers': [],
            auth: state.auth,
            requestedModel: state.config.model,
            payload: editPayload,
          },
          { services: subServices },
        )
      : producer.run(
          state.subRequests.imageGenerations,
          {
            'http.headers': [],
            auth: state.auth,
            requestedModel: state.config.model,
            payload: generationsPayload!,
          },
          { services: subServices },
        );

    let answer: Awaited<typeof call>;
    try {
      answer = await call;
    } catch (panic) {
      producer.abort(call, panic).discard();
      throw panic;
    }

    if (answer.outcome.kind === 'error') {
      producer.discard(call);
      if (producer.signal.aborted) {
        return abortedTerminal();
      }
      const status = answer.outcome.error.status ?? answer.http?.status ?? 502;
      const retryHeaders = answer.outcome.error.headers ?? answer.http?.headers;

      if (status === 429 && retry < MAX_RATE_LIMIT_RETRIES) {
        const base = 1000 * 2 ** retry;
        const backoffMs = base + Math.random() * base * 0.25;
        const delayMs = Math.min(parseRetryAfterHeadersMs(retryHeaders) ?? backoffMs, RETRY_CAP_MS);
        try {
          await sleep(delayMs, producer.signal);
        } catch (error) {
          if (producer.signal.aborted) {
            return abortedTerminal();
          }
          throw error;
        }
        continue;
      }

      return imageTerminal(prompt, action, {
        ok: false,
        error: imageErrorFromProtocolError(answer.outcome.error, status),
      });
    }

    try {
      if (answer.outcome.kind === 'result') {
        const b64 = extractB64FromResult(answer.outcome.value);
        if (b64 === null) {
          return imageTerminal(prompt, action, {
            ok: false,
            error: {
              type: 'image_generation_error',
              message: 'Image backend response did not contain image bytes.',
              code: 'server_error',
              retryable: true,
            },
          });
        }
        return imageTerminal(prompt, action, {
          ok: true,
          b64,
          echo: extractEcho(answer.outcome.value),
        });
      }

      // Streaming image sub-request: decode partial images and read any SSE
      // error `code`/`type` from terminal `Err` items.
      const cursor = producer.read(answer.outcome.stream);
      let finalB64: string | undefined;
      let finalEcho: EchoFields = {};
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            if (producer.signal.aborted) {
              return abortedTerminal();
            }
            if (item.error.kind === 'protocol' && item.error.event !== undefined) {
              const rawEvent = item.error.event;
              const details = isJsonObject(rawEvent.error) ? rawEvent.error : rawEvent;
              const code = typeof details.code === 'string' ? details.code : 'server_error';
              const errType = typeof details.type === 'string' ? details.type : 'image_generation_error';
              const message = typeof details.message === 'string'
                ? details.message
                : 'Image backend stream reported an error.';
              return imageTerminal(prompt, action, {
                ok: false,
                error: {
                  type: errType,
                  code,
                  message,
                  retryable: isRetryableImageError(code, errType),
                },
              });
            }
            const message = item.error.kind === 'transport'
              ? item.error.message
              : item.error.cause instanceof Error ? item.error.cause.message : String(item.error.cause);
            return imageTerminal(prompt, action, {
              ok: false,
              error: {
                type: 'image_generation_error',
                code: 'server_error',
                message,
                retryable: true,
              },
            });
          }

          const evt = item.value.data;
          const type = typeof evt.type === 'string' ? evt.type : '';
          if (type.endsWith('.partial_image')) {
            yield {
              type: 'response.image_generation_call.partial_image',
              partial_image_index: typeof evt.partial_image_index === 'number' ? evt.partial_image_index : 0,
              partial_image_b64: typeof evt.b64_json === 'string' ? evt.b64_json : '',
              ...extractEcho(evt),
            };
          } else if (type.endsWith('.completed')) {
            finalB64 = typeof evt.b64_json === 'string' ? evt.b64_json : undefined;
            finalEcho = extractEcho(evt);
          }
        }
      } finally {
        cursor.discard();
      }

      if (finalB64 === undefined) {
        return imageTerminal(prompt, action, {
          ok: false,
          error: {
            type: 'image_generation_error',
            message: 'Image backend stream ended without a completed image.',
            code: 'server_error',
            retryable: true,
          },
        });
      }
      return imageTerminal(prompt, action, {
        ok: true,
        b64: finalB64,
        echo: finalEcho,
      });
    } finally {
      producer.discard(call);
    }
  }
};

export const expandImageGenerationCall = (
  item: OpenAIResponsesInputImageGenerationCall,
  replay?: { readonly data: unknown },
): ServerToolHistoryExpansion => {
  if (replay !== undefined && !isJsonObject(replay.data)) {
    throw new TypeError('Invalid image generation replay data');
  }
  const id = item.id !== undefined && item.id.length > 0 ? item.id : synthesizeImageGenerationCallId();
  const output = item.status === 'failed'
    ? JSON.stringify({
        ok: false,
        error: {
          type: item.error?.type ?? 'image_generation_error',
          code: item.error?.code ?? 'server_error',
          message: item.error?.message ?? 'Image generation failed.',
          retryable: isRetryableImageError(item.error?.code ?? '', item.error?.type),
        },
      })
    : JSON.stringify({ ok: true, status: 'completed', id });
  const feedback: Array<Extract<CanonicalOpenAIResponsesInputItem, { type: 'message' }> & { role: 'user' }> = [];

  if (item.status !== 'failed' && typeof item.result === 'string' && item.result.length > 0) {
    const mime = item.output_format === 'jpeg' ? 'image/jpeg' : 'image/png';
    feedback.push({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Generated image:' },
        { type: 'input_image', image_url: `data:${mime};base64,${item.result}`, detail: 'auto' },
      ],
    });
  }
  if (replay !== undefined && isEqual(replay.data, imageReplayInputs(item))) {
    return { callSource: 'replay', output, feedback };
  }
  return {
    callSource: 'synthesized',
    synthesizedCall: { callId: `cc_from_${id}`, arguments: JSON.stringify({ prompt: item.revised_prompt ?? '' }) },
    output,
    feedback,
  };
};

export const imageGenerationServerTool: ServerToolRegistration = async context => {
  if (
    context.targetApi === 'openaiResponses'
    && !context.candidate.model.enabledFlags.includes('openai-responses-image-generation-shim')
  ) {
    return { type: 'inactive' };
  }

  const declarations = collectOpenAIResponsesToolEntries(context.payload);
  const tools = declarations.map(entry => entry.tool);
  const hasHostedTool = tools.some(isHostedImageGenerationTool);
  const hasReplayInput = context.payload.input.some(item => item.type === 'image_generation_call');
  if (!hasHostedTool && !hasReplayInput) return { type: 'inactive' };

  const expandHistoryItem = (item: CanonicalOpenAIResponsesInputItem, replay?: { readonly data: unknown }) =>
    item.type === 'image_generation_call'
      ? expandImageGenerationCall(item, replay)
      : undefined;

  if (!hasHostedTool) {
    return {
      type: 'active',
      baseToolName: SHIM_TOOL_NAME,
      expandHistoryItem,
    };
  }

  const prepared = prepareImageGenerationConfig(tools, declarations.map(entry => entry.path));
  if (!prepared.ok) {
    return {
      type: 'invalid-request',
      message: prepared.error.message,
      param: prepared.error.param,
      code: prepared.error.code,
    };
  }
  const config = prepared.config;
  const inspectSources = createImageSourceInspector();
  const initialInspection = inspectSources(context.payload.input);
  const initialOperation = resolveImageOperation(config, initialInspection);
  if (!initialOperation.ok) {
    return {
      type: 'invalid-request',
      message: initialOperation.error.message,
      param: initialOperation.error.param,
      errorType: initialOperation.error.errorType,
      code: initialOperation.error.code,
    };
  }

  const materializer = createRemoteImageMaterializer(
    context.scope.services.externalImageFetcher,
    context.scope.signal,
  );
  const remoteInputs = initialInspection.sources.filter(isRemoteImageSource);
  const materializedInputs = await materializer.inputs(remoteInputs);
  if ('aborted' in materializedInputs) {
    return {
      type: 'invalid-request',
      message: 'Request aborted while fetching external image.',
      param: null,
      errorType: 'cancelled',
      code: 'cancelled',
    };
  }
  if (!materializedInputs.ok) {
    return {
      type: 'invalid-request',
      message: materializedInputs.error.message,
      param: materializedInputs.error.param,
      errorType: materializedInputs.error.errorType,
      code: materializedInputs.error.code,
    };
  }

  let mask: ImageSource | undefined;
  if (config.mask !== undefined) {
    if (isRemoteImageSource(config.mask)) {
      const remoteMask = config.mask;
      const materializedMask = await materializer.mask(remoteMask);
      if ('aborted' in materializedMask) {
        return {
          type: 'invalid-request',
          message: 'Request aborted while fetching image mask.',
          param: null,
          errorType: 'cancelled',
          code: 'cancelled',
        };
      }
      if (!materializedMask.ok) {
        return {
          type: 'invalid-request',
          message: materializedMask.error.message,
          param: materializedMask.error.param,
          errorType: materializedMask.error.errorType,
          code: materializedMask.error.code,
        };
      }
      if (remoteMask.afterMaterializationError !== undefined) {
        return {
          type: 'invalid-request',
          message: remoteMask.afterMaterializationError.message,
          param: remoteMask.afterMaterializationError.param,
          code: remoteMask.afterMaterializationError.code,
        };
      }
      mask = materializedMask.source;
    } else {
      mask = config.mask;
    }
  }

  const { mask: _unmaterializedMask, ...configWithoutMask } = config;
  const materializedConfig: MaterializedImageGenerationConfig = {
    ...configWithoutMask,
    ...(mask === undefined ? {} : { mask }),
  };

  const state: ShimState = {
    config: materializedConfig,
    auth: context.auth,
    subRequests: context.subRequests,
    imageDispatchCount: 0,
  };

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem,
    hosted: {
      hostedTypes: ['image_generation'],
      recognizeHostedTool: recognizeImageGenerationTool,
      buildFunctionTool: buildImageGenerationFunctionTool,
      dispatcher: ({ intercepted, liveInput }) => {
        const promptArg = intercepted.parsedArguments !== null && typeof intercepted.parsedArguments.prompt === 'string'
          ? intercepted.parsedArguments.prompt
          : '';
        const id = synthesizeImageGenerationCallId();
        const operation = resolveImageOperation(materializedConfig, inspectSources(liveInput));
        if (!operation.ok) {
          throw new Error(`image_generation live source invariant violated after request validation: ${operation.error.message}`);
        }
        const sources = operation.sources.map(source =>
          isRemoteImageSource(source) ? materializer.cached(source) : source);

        const budgetExhausted = state.imageDispatchCount >= IMAGE_ITERATION_CAP;
        if (!budgetExhausted) state.imageDispatchCount += 1;

        return [{
          id,
          startItem: { type: 'image_generation_call', status: 'in_progress' },
          startEvents: [
            { type: 'response.image_generation_call.in_progress' },
            { type: 'response.image_generation_call.generating' },
          ],
          run: async function* run(producer) {
            if (budgetExhausted) {
              return imageTerminal(promptArg, 'generate', {
                ok: false,
                error: {
                  type: 'image_generation_error',
                  code: 'tool_call_budget_exhausted',
                  message: `Image generation budget (${IMAGE_ITERATION_CAP} attempts) reached for this response. Summarize and finish without another image.`,
                  retryable: false,
                },
              });
            }
            return yield* streamImageGeneration(
              promptArg,
              operation.action,
              operation.action === 'edit',
              sources,
              state,
            )(producer);
          },
        }];
      },
    },
  };
};
