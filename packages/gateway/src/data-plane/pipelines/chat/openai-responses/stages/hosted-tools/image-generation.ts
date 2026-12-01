import { isEqual } from 'es-toolkit';

import { sleep } from '../../../../../../shared/sleep.ts';
import type {
  ExternalImageFetcher,
  ExternalImageFetchResult,
} from '../../../../common/lib/external-image-fetcher.ts';
import type { OpenAIResponsesSubRequestEntries } from '../../lib/facts.ts';
import type {
  HostedToolContext,
  HostedToolFailure,
  ServerToolHistoryExpansion,
  ServerToolLifecycleEvent,
  ServerToolOutputItem,
  ServerToolRegistration,
  ServerToolSlotResult,
} from '../hosted-tools.ts';
import { getHeader } from '@floway-dev/http';
import { dimensionsFromBytes, getImageProcessor } from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeHex,
  isImageMediaType,
  isJsonObject,
  mediaTypeEssence,
} from '@floway-dev/protocols/common';
import type {
  OpenAIImagesEditsPayload,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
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

export const SHIM_TOOL_NAME = 'image_generation';
export const DEFAULT_IMAGE_MODEL = 'gpt-image-2';

const IMAGE_ITERATION_CAP = 10;

const ALLOWED_SIZES = new Set(['1024x1024', '1024x1536', '1536x1024', 'auto']);
const ALLOWED_QUALITIES = new Set(['low', 'medium', 'high', 'auto']);
const ALLOWED_BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);
const ALLOWED_OUTPUT_FORMATS = new Set(['png', 'jpeg']);
const ALLOWED_MODERATIONS = new Set(['auto', 'low']);
const ALLOWED_ACTIONS = new Set(['generate', 'edit', 'auto']);
const ALLOWED_INPUT_FIDELITY = new Set(['high', 'low']);

type EditMime = 'image/png' | 'image/jpeg' | 'image/webp';

const EDIT_MIME_ALIASES: Record<string, EditMime> = {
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

export const isHostedImageGenerationTool = (
  tool: OpenAIResponsesTool,
): tool is OpenAIResponsesImageGenerationTool => tool.type === 'image_generation';

export const recognizeImageGenerationTool = (
  raw: OpenAIResponsesTool,
): OpenAIResponsesImageGenerationTool | undefined => (isHostedImageGenerationTool(raw) ? raw : undefined);

interface ImageSource {
  readonly bytes: ArrayBuffer;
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

const isRemoteImageSource = (source: ImageSourceReference): source is RemoteImageSource => 'wireUrl' in source;

const copyToArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
};

const prepareEditSources = async (sources: readonly ImageSource[]): Promise<readonly PreparedImageSource[]> => {
  const preparedByContent = new Map<string, Promise<PreparedImageSource>>();
  return await Promise.all(
    sources.map(async source => {
      const mimeType = editSupportedMime(source.mimeType);
      if (mimeType !== null) return { bytes: source.bytes, mimeType };
      const digest = await crypto.subtle.digest('SHA-256', source.bytes);
      const key = `${source.mimeType}\u0000${encodeHex(new Uint8Array(digest))}`;

      let prepared = preparedByContent.get(key);
      if (prepared === undefined) {
        // Native OpenAI Responses accepts formats such as GIF while the
        // standalone edits endpoint accepts PNG/JPEG/WebP only.
        // https://github.com/openai/openai-node/blob/ec2f57fd0d66e94782656b986d7b3eb03225369c/src/resources/images.ts#L560-L572
        prepared = getImageProcessor()
          .compressToWebp(new Uint8Array(source.bytes), null)
          .then(encoded => ({ bytes: copyToArrayBuffer(encoded), mimeType: 'image/webp' }) satisfies PreparedImageSource);
        preparedByContent.set(key, prepared);
      }
      return await prepared;
    }),
  );
};

const base64ToArrayBuffer = (b64: string): ArrayBuffer => copyToArrayBuffer(decodeForgivingBase64(b64));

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
    decoded = { bytes: base64ToArrayBuffer(payload), mimeType };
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
    const source = { bytes: base64ToArrayBuffer(payload), mimeType };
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
): Promise<{ readonly sources: readonly PreparedImageSource[]; readonly mask?: PreparedImageSource }> => {
  if (config.mask === undefined) return { sources: await prepareEditSources(sources) };
  const prepared = await prepareEditSources([...sources, config.mask]);
  const mask = prepared.at(-1);
  if (mask === undefined) throw new Error('Missing prepared image edit mask');
  return { sources: prepared.slice(0, -1), mask };
};

interface PrepareConfigError {
  readonly message: string;
  readonly param: string;
  readonly code:
    | 'unknown_parameter'
    | 'invalid_value'
    | 'integer_below_min_value'
    | 'integer_above_max_value'
    | 'unsupported_image_source';
}

type PrepareConfigResult =
  | { readonly ok: true; readonly config: ImageGenerationConfig }
  | { readonly ok: false; readonly error: PrepareConfigError };

const invalidValue = (param: string, value: unknown, allowed: Iterable<string>): PrepareConfigError => ({
  message: `Invalid value: ${JSON.stringify(value)}. Supported values are: ${[...allowed].map(v => `'${v}'`).join(', ')}.`,
  param,
  code: 'invalid_value',
});

const integerInRange = (value: unknown, param: string, min: number, max: number): PrepareConfigError | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      message: `Invalid value: ${JSON.stringify(value)}. Expected an integer in [${min}, ${max}].`,
      param,
      code: 'invalid_value',
    };
  }
  if (value < min) {
    return { message: `Invalid value: ${value}. Expected an integer >= ${min}.`, param, code: 'integer_below_min_value' };
  }
  if (value > max) {
    return { message: `Invalid value: ${value}. Expected an integer <= ${max}.`, param, code: 'integer_above_max_value' };
  }
  return null;
};

// https://developers.openai.com/api/docs/guides/tools-image-generation
const validateHostedImageGenerationEntry = (
  tool: OpenAIResponsesImageGenerationTool,
  toolPath: string,
): PrepareConfigResult => {
  const path = (field: string): string => `${toolPath}.${field}`;

  for (const [key, value] of Object.entries(tool)) {
    if (!KNOWN_TOOL_FIELDS.has(key) && value !== undefined) {
      return {
        ok: false,
        error: { message: `Unknown parameter: '${path(key)}'.`, param: path(key), code: 'unknown_parameter' },
      };
    }
  }

  const modelRaw: unknown = tool.model;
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
  const size: unknown = tool.size;
  if (size !== undefined && size !== null && (typeof size !== 'string' || !ALLOWED_SIZES.has(size))) {
    return { ok: false, error: invalidValue(path('size'), size, ALLOWED_SIZES) };
  }
  const quality: unknown = tool.quality;
  if (quality !== undefined && quality !== null && (typeof quality !== 'string' || !ALLOWED_QUALITIES.has(quality))) {
    return { ok: false, error: invalidValue(path('quality'), quality, ALLOWED_QUALITIES) };
  }
  const background: unknown = tool.background;
  if (background !== undefined && background !== null && (typeof background !== 'string' || !ALLOWED_BACKGROUNDS.has(background))) {
    return { ok: false, error: invalidValue(path('background'), background, ALLOWED_BACKGROUNDS) };
  }
  const outputFormat: unknown = tool.output_format;
  if (outputFormat !== undefined && outputFormat !== null && (typeof outputFormat !== 'string' || !ALLOWED_OUTPUT_FORMATS.has(outputFormat))) {
    return { ok: false, error: invalidValue(path('output_format'), outputFormat, ALLOWED_OUTPUT_FORMATS) };
  }
  const moderation: unknown = tool.moderation;
  if (moderation !== undefined && moderation !== null && (typeof moderation !== 'string' || !ALLOWED_MODERATIONS.has(moderation))) {
    return { ok: false, error: invalidValue(path('moderation'), moderation, ALLOWED_MODERATIONS) };
  }
  const action: unknown = tool.action;
  if (action !== undefined && action !== null && (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action))) {
    return { ok: false, error: invalidValue(path('action'), action, ALLOWED_ACTIONS) };
  }
  const inputFidelity: unknown = tool.input_fidelity;
  if (inputFidelity !== undefined && inputFidelity !== null && (typeof inputFidelity !== 'string' || !ALLOWED_INPUT_FIDELITY.has(inputFidelity))) {
    return { ok: false, error: invalidValue(path('input_fidelity'), inputFidelity, ALLOWED_INPUT_FIDELITY) };
  }
  const compressionError = integerInRange(tool.output_compression, path('output_compression'), 0, 100);
  if (compressionError !== null) return { ok: false, error: compressionError };
  const partialError = integerInRange(tool.partial_images, path('partial_images'), 0, 3);
  if (partialError !== null) return { ok: false, error: partialError };

  // https://github.com/openai/openai-openapi/blob/5162af98d3147432c14680df789e8e12d4891e6b/openapi.yaml#L51524-L51539
  // https://github.com/Azure/azure-rest-api-specs/blob/bc54681a2af2c09a6254ce9a57fdb78d71d04eba/specification/ai/data-plane/OpenAI.v1/azure-v1-v1-generated.yaml#L19479-L19505
  const maskField: unknown = tool.input_image_mask;
  let mask: ImageSourceReference | undefined;
  if (maskField !== undefined && maskField !== null) {
    if (!isJsonObject(maskField)) {
      return { ok: false, error: invalidValue(path('input_image_mask'), maskField, ['{ image_url }']) };
    }
    const fileIdError: PrepareConfigError | null = typeof maskField.file_id === 'string' && maskField.file_id.length > 0
      ? {
          message: 'Floway cannot resolve input_image_mask.file_id; remove file_id and provide image_url alone.',
          param: path('input_image_mask.file_id'),
          code: 'unsupported_image_source',
        }
      : null;
    const maskUrl = maskField.image_url;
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
      ...(outputFormat === 'png' || outputFormat === 'jpeg' ? { output_format: outputFormat } : {}),
      ...(background === 'transparent' || background === 'opaque' || background === 'auto' ? { background } : {}),
      ...(moderation === 'auto' || moderation === 'low' ? { moderation } : {}),
      ...(typeof tool.output_compression === 'number' ? { output_compression: tool.output_compression } : {}),
      ...(typeof tool.partial_images === 'number' ? { partial_images: tool.partial_images } : {}),
      ...(inputFidelity === 'high' || inputFidelity === 'low' ? { input_fidelity: inputFidelity } : {}),
      ...(mask !== undefined ? { mask } : {}),
      action: action === 'generate' || action === 'edit' ? action : 'auto',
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
    const validated = validateHostedImageGenerationEntry(tool, paths[index] ?? `tools[${index}]`);
    if (!validated.ok) return validated;
    config = validated.config;
  }
  if (config === undefined) {
    return { ok: false, error: { message: 'No image_generation tool present.', param: 'tools', code: 'unknown_parameter' } };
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
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output'
      ? item.output
      : undefined;
  if (!Array.isArray(content)) return [];
  const field = item.type === 'message' ? 'content' : 'output';
  return content.flatMap((block, contentIndex) =>
    block.type === 'input_image'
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

// https://platform.openai.com/docs/guides/images-vision#image-input-requirements
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 50 * 1024 * 1024;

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

type RemoteMaterializationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly aborted: true; readonly cause: unknown }
  | { readonly ok: false; readonly aborted: false; readonly error: ImageOperationError };

const createRemoteImageMaterializer = (fetchImage: ExternalImageFetcher, requestSignal: AbortSignal) => {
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
    const bytes = copyToArrayBuffer(fetched.data);
    const result: ImageSource = { bytes, mimeType };
    materializedByData.set(fetched.data, result);
    return { ok: true, source: result };
  };

  return {
    async inputs(sources: readonly RemoteImageSource[]): Promise<RemoteMaterializationOutcome<void>> {
      for (const source of sources) {
        if (requestSignal.aborted) {
          return { ok: false, aborted: true, cause: requestSignal.reason };
        }
        const result = await materialize(source);
        if (!result.ok) {
          if (requestSignal.aborted || result.failure.type === 'aborted') {
            return {
              ok: false,
              aborted: true,
              cause: requestSignal.aborted
                ? requestSignal.reason
                : result.failure.type === 'aborted'
                  ? result.failure.reason
                  : undefined,
            };
          }
          return { ok: false, aborted: false, error: remoteInputError(source, result.failure) };
        }
        materialized.set(source.wireUrl, result.source);
      }
      return { ok: true, value: undefined };
    },
    async mask(source: RemoteImageSource): Promise<RemoteMaterializationOutcome<ImageSource>> {
      if (requestSignal.aborted) {
        return { ok: false, aborted: true, cause: requestSignal.reason };
      }
      const result = await materialize(source);
      if (!result.ok) {
        if (requestSignal.aborted || result.failure.type === 'aborted') {
          return {
            ok: false,
            aborted: true,
            cause: requestSignal.aborted
              ? requestSignal.reason
              : result.failure.type === 'aborted'
                ? result.failure.reason
                : undefined,
          };
        }
        return {
          ok: false,
          aborted: false,
          error: result.failure.type === 'invalid-url'
            ? invalidRemoteUrlError(source.invalidUrlParam)
            : REMOTE_MASK_ERROR,
        };
      }
      materialized.set(source.wireUrl, result.source);
      return { ok: true, value: result.source };
    },
    cached(source: RemoteImageSource): ImageSource {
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
  readonly sources: ImageSourceReference[];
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

export const createImageSourceInspector = (): ((input: readonly CanonicalOpenAIResponsesInputItem[]) => ImageSourceInspection) => {
  const decodedSources = new Map<string, ImageSource | null>();
  return input => inspectImageSourcesWithCache(input, decodedSources);
};

export const inspectImageSources = (input: readonly CanonicalOpenAIResponsesInputItem[]): ImageSourceInspection =>
  createImageSourceInspector()(input);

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
  const action = config.action === 'edit' || (config.action === 'auto' && hasEditContext) ? 'edit' : 'generate';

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
  readonly output_format?: 'png' | 'jpeg';
  readonly quality?: 'low' | 'medium' | 'high';
  readonly background?: 'transparent' | 'opaque';
  readonly size?: string;
}

export type ImageOutcome =
  | { readonly ok: true; readonly b64: string; readonly echo: EchoFields }
  | { readonly ok: false; readonly error: ImageError };

const extractEcho = (source: unknown): EchoFields => {
  if (!isJsonObject(source)) return {};
  return {
    ...(source.output_format === 'png' || source.output_format === 'jpeg' ? { output_format: source.output_format } : {}),
    ...(source.quality === 'low' || source.quality === 'medium' || source.quality === 'high' ? { quality: source.quality } : {}),
    ...(source.background === 'transparent' || source.background === 'opaque' ? { background: source.background } : {}),
    ...(typeof source.size === 'string' ? { size: source.size } : {}),
  };
};

const RETRYABLE_IMAGE_ERROR_CODES = new Set([
  'EngineOverloaded',
  'server_error',
  'image_generation_server_error',
  'image_generation_failed',
]);

const isRetryableImageError = (code: string, type?: string): boolean =>
  RETRYABLE_IMAGE_ERROR_CODES.has(code) || (type !== undefined && RETRYABLE_IMAGE_ERROR_CODES.has(type));

const errorFromBody = (body: unknown, status: number, source: 'local' | 'upstream'): ImageError => {
  const error = isJsonObject(body) && isJsonObject(body.error) ? body.error : undefined;
  const message = typeof error?.message === 'string' ? error.message : `Image backend returned HTTP ${status}`;
  if (source === 'local' && (status === 404 || status === 400)) {
    return {
      type: 'image_generation_error',
      message,
      code: status === 404 ? 'model_not_found' : 'model_not_supported',
      retryable: false,
    };
  }
  const code = typeof error?.code === 'string' ? error.code : `upstream_${status}`;
  const type = typeof error?.type === 'string' ? error.type : 'image_generation_error';
  return { type, code, message, retryable: isRetryableImageError(code, type) };
};

const buildGenerationsBody = (
  prompt: string,
  config: MaterializedImageGenerationConfig,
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

const buildEditsRequest = (
  prompt: string,
  config: MaterializedImageGenerationConfig,
  sources: readonly PreparedImageSource[],
  mask: PreparedImageSource | undefined,
  stream: boolean,
): OpenAIImagesEditsPayload => {
  const parameters: Record<string, string | number | boolean> = {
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
      bytes: new Uint8Array(source.bytes),
      name: `image_${index}.${editFileExt(source.mimeType)}`,
      mediaType: source.mimeType,
    },
  }));
  const maskFile = mask === undefined
    ? undefined
    : {
        bytes: new Uint8Array(mask.bytes),
        name: `mask.${editFileExt(mask.mimeType)}`,
        mediaType: mask.mimeType,
      };
  return {
    images,
    ...(maskFile === undefined ? {} : { mask: { type: 'upload' as const, file: maskFile } }),
    parameters,
  };
};

const serverError = (error: unknown): ImageError => ({
  type: 'image_generation_error',
  message: error instanceof Error ? error.message : String(error),
  code: 'server_error',
  retryable: true,
});

// https://github.com/openai/openai-python/blob/d76d8c11c1da9f97aa8a0aaee8ccd44d2bc8f5e7/src/openai/_base_client.py#L789
const RETRY_CAP_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_COMPLETED_IMAGE_BYTES = 64 * 1024 * 1024;

export const parseRetryAfterMs = (headers: Headers): number | null => {
  for (const name of ['retry-after-ms', 'x-ms-retry-after-ms']) {
    const raw = headers.get(name);
    if (raw === null) continue;
    const ms = Number(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ra = headers.get('retry-after');
  if (ra !== null) {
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

const imageReplayInputs = (
  item: Pick<
    OpenAIResponsesInputImageGenerationCall,
    'action' | 'revised_prompt' | 'size' | 'quality' | 'output_format' | 'background'
  >,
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
      error: { message: outcome.error.message, code: outcome.error.code, type: outcome.error.type, param: null },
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

type ImageStreamSignal =
  | { readonly kind: 'partial'; readonly index: number; readonly b64: string; readonly echo: EchoFields }
  | { readonly kind: 'completed'; readonly b64: string | undefined; readonly echo: EchoFields }
  | { readonly kind: 'error'; readonly error: ImageError }
  | null;

export const parseImageStreamEvent = ({ data: evt, eventName }: OpenAIImagesStreamItem): ImageStreamSignal => {
  const type = evt.type ?? eventName;
  if (type === undefined) return null;
  if (type.endsWith('.partial_image')) {
    return {
      kind: 'partial',
      index: typeof evt.partial_image_index === 'number' ? evt.partial_image_index : 0,
      b64: typeof evt.b64_json === 'string' ? evt.b64_json : '',
      echo: extractEcho(evt),
    };
  }
  if (type.endsWith('.completed')) {
    return {
      kind: 'completed',
      b64: typeof evt.b64_json === 'string' ? evt.b64_json : undefined,
      echo: extractEcho(evt),
    };
  }
  if (type === 'error') {
    const err = isJsonObject(evt.error) ? evt.error : undefined;
    const code = typeof err?.code === 'string' ? err.code : 'server_error';
    const errType = typeof err?.type === 'string' ? err.type : 'image_generation_error';
    return {
      kind: 'error',
      error: {
        type: errType,
        code,
        message: typeof err?.message === 'string' ? err.message : 'Image backend stream reported an error.',
        retryable: isRetryableImageError(code, errType),
      },
    };
  }
  return null;
};

const streamImageGeneration = async function* (
  prompt: string,
  action: 'generate' | 'edit',
  sources: readonly ImageSource[],
  config: MaterializedImageGenerationConfig,
  { scope }: HostedToolContext,
  entries: Pick<OpenAIResponsesSubRequestEntries, 'imageGenerations' | 'imageEdits'>,
): AsyncGenerator<ServerToolLifecycleEvent, ServerToolSlotResult | { readonly failure: HostedToolFailure }> {
  const wantsPartials = (config.partial_images ?? 0) > 0;
  let editRequest: OpenAIImagesEditsPayload | undefined;
  if (action === 'edit') {
    const prepared = await prepareEditRequest(sources, config);
    editRequest = buildEditsRequest(prompt, config, prepared.sources, prepared.mask, wantsPartials);
  }

  const finish = (outcome: ImageOutcome): ServerToolSlotResult => imageTerminal(prompt, action, outcome);
  for (let retry = 0; ; retry++) {
    if (scope.signal.aborted) {
      return { failure: { kind: 'abort', cause: scope.signal.reason } };
    }
    const subServices = scope.services.createSubRequestServices();
    const call = editRequest === undefined
      ? scope.run(
          entries.imageGenerations,
          {
            'http.headers': [],
            'serve.startedAt': Date.now(),
            payload: buildGenerationsBody(prompt, config, wantsPartials),
          },
          { services: subServices },
        )
      : scope.run(
          entries.imageEdits,
          {
            'http.headers': [],
            'serve.startedAt': Date.now(),
            requestedModel: config.model,
            payload: editRequest,
          },
          { services: subServices },
        );

    let delayMs: number | undefined;
    try {
      const answer = await call;
      const { http, outcome } = answer;
      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          return { failure: { kind: 'abort', cause: scope.signal.reason } };
        }
        const status = http?.status ?? 502;
        if (status === 429 && retry < MAX_RATE_LIMIT_RETRIES) {
          const headers = new Headers();
          for (const headerName of ['retry-after-ms', 'x-ms-retry-after-ms', 'retry-after']) {
            const value = http && getHeader(http.headers, headerName);
            if (typeof value === 'string') headers.set(headerName, value);
          }
          const base = 1000 * 2 ** retry;
          delayMs = Math.min(parseRetryAfterMs(headers) ?? base + Math.random() * base * 0.25, RETRY_CAP_MS);
        } else {
          return finish({ ok: false, error: errorFromBody(outcome.error, status, outcome.source) });
        }
      } else if (outcome.kind === 'result') {
        const first = Array.isArray(outcome.result.data) ? outcome.result.data[0] : undefined;
        if (isJsonObject(first) && typeof first.b64_json === 'string') {
          return finish({ ok: true, b64: first.b64_json, echo: extractEcho(outcome.result) });
        }
        if (scope.signal.aborted) {
          return { failure: { kind: 'abort', cause: scope.signal.reason } };
        }
        return finish({
          ok: false,
          error: {
            type: 'image_generation_error',
            message: 'Image backend response did not contain image bytes.',
            code: 'server_error',
            retryable: true,
          },
        });
      } else {
        const cursor = scope.read(outcome.stream);
        let streamState: 'open' | 'done' | 'err' = 'open';
        let finalB64: string | undefined;
        let finalEcho: EchoFields = {};
        try {
          for await (const item of cursor) {
            if (!item.ok) {
              streamState = 'err';
              if (scope.signal.aborted) {
                return { failure: { kind: 'abort', cause: scope.signal.reason } };
              }
              return finish({ ok: false, error: serverError(item.error.cause) });
            }
            const signal = parseImageStreamEvent(item.value);
            if (signal === null) continue;
            if (signal.kind === 'partial') {
              yield {
                type: 'response.image_generation_call.partial_image',
                partial_image_index: signal.index,
                partial_image_b64: signal.b64,
                ...signal.echo,
              };
            } else if (signal.kind === 'completed') {
              if (signal.b64 !== undefined && signal.b64.length > MAX_COMPLETED_IMAGE_BYTES) {
                throw new RangeError(
                  `Hosted image completion exceeds the ${MAX_COMPLETED_IMAGE_BYTES}-byte base64 limit`,
                );
              }
              finalB64 = signal.b64;
              finalEcho = signal.echo;
            } else {
              cursor.discard();
              streamState = 'done';
              if (scope.signal.aborted) {
                return { failure: { kind: 'abort', cause: scope.signal.reason } };
              }
              return finish({ ok: false, error: signal.error });
            }
          }
          streamState = 'done';
        } finally {
          if (streamState === 'open') cursor.discard();
        }
        if (scope.signal.aborted) {
          return { failure: { kind: 'abort', cause: scope.signal.reason } };
        }
        return finalB64 === undefined
          ? finish({
              ok: false,
              error: {
                type: 'image_generation_error',
                message: 'Image backend stream ended without a completed image.',
                code: 'server_error',
                retryable: true,
              },
            })
          : finish({ ok: true, b64: finalB64, echo: finalEcho });
      }
    } finally {
      scope.abort(call).discard();
    }

    try {
      await sleep(delayMs, scope.signal);
    } catch (error) {
      if (scope.signal.aborted) {
        return { failure: { kind: 'abort', cause: scope.signal.reason } };
      }
      throw error;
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
  const feedback: ServerToolHistoryExpansion['feedback'] = [];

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

export const createImageGenerationServerTool = (
  entries?: Pick<OpenAIResponsesSubRequestEntries, 'imageGenerations' | 'imageEdits'>,
): ServerToolRegistration => async (facts, scope) => {
  const { payload: request, model, target } = facts;
  if (target === 'openaiResponses' && !model.enabledFlags.includes('openai-responses-image-generation-shim')) {
    return { type: 'inactive' };
  }

  const declarations = collectOpenAIResponsesToolEntries(request);
  const tools = declarations.map(entry => entry.tool);
  const hasHostedTool = tools.some(isHostedImageGenerationTool);
  const hasReplayInput = request.input.some(item => item.type === 'image_generation_call');
  if (!hasHostedTool && !hasReplayInput) return { type: 'inactive' };

  const expandHistoryItem = (item: CanonicalOpenAIResponsesInputItem, replay?: { readonly data: unknown }) =>
    item.type === 'image_generation_call' ? expandImageGenerationCall(item, replay) : undefined;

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
  const initialInspection = inspectSources(request.input);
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

  const materializer = createRemoteImageMaterializer(scope.services.externalImageFetcher, scope.signal);
  const remoteInputs = initialInspection.sources.filter(isRemoteImageSource);
  const materializedInputs = await materializer.inputs(remoteInputs);
  if (!materializedInputs.ok) {
    if (materializedInputs.aborted) return { type: 'abort', cause: materializedInputs.cause };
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
      if (!materializedMask.ok) {
        if (materializedMask.aborted) return { type: 'abort', cause: materializedMask.cause };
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
      mask = materializedMask.value;
    } else {
      mask = config.mask;
    }
  }

  const { mask: _unmaterializedMask, ...configWithoutMask } = config;
  const materializedConfig: MaterializedImageGenerationConfig = {
    ...configWithoutMask,
    ...(mask === undefined ? {} : { mask }),
  };

  let imageDispatchCount = 0;

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem,
    hosted: {
      hostedTypes: ['image_generation'],
      recognizeHostedTool: recognizeImageGenerationTool,
      buildFunctionTool: buildImageGenerationFunctionTool,
      dispatcher: ({ intercepted }, context) => {
        if (entries === undefined) {
          throw new Error('OpenAI Responses hosted image generation requires image sub-request entries');
        }
        const promptArg = intercepted.parsedArguments !== null && typeof intercepted.parsedArguments.prompt === 'string'
          ? intercepted.parsedArguments.prompt
          : '';
        const id = synthesizeImageGenerationCallId();
        const operation = resolveImageOperation(materializedConfig, inspectSources(context.facts.payload.input));
        if (!operation.ok) {
          throw new Error(`image_generation live source invariant violated after request validation: ${operation.error.message}`);
        }
        const sources = operation.sources.map(source =>
          isRemoteImageSource(source) ? materializer.cached(source) : source);

        const budgetExhausted = imageDispatchCount >= IMAGE_ITERATION_CAP;
        if (!budgetExhausted) imageDispatchCount += 1;

        return [{
          id,
          startItem: { type: 'image_generation_call', status: 'in_progress' },
          startEvents: [
            { type: 'response.image_generation_call.in_progress' },
            { type: 'response.image_generation_call.generating' },
          ],
          async *run() {
            return budgetExhausted
              ? imageTerminal(promptArg, 'generate', {
                  ok: false,
                  error: {
                    type: 'image_generation_error',
                    code: 'tool_call_budget_exhausted',
                    message: `Image generation budget (${IMAGE_ITERATION_CAP} attempts) reached for this response. Summarize and finish without another image.`,
                    retryable: false,
                  },
                })
              : yield* streamImageGeneration(promptArg, operation.action, sources, materializedConfig, context, entries);
          },
        }];
      },
    },
  };
};
