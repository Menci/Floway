import { isEqual } from 'es-toolkit';

import {
  abortedOperationStreamReason, createExternalImageFetcher, editFileExt, editSupportedMime,
  IMAGE_HEADER_SNIFF_BYTES, isAbortedOperationStreamError, sniffImageMimeFromPrefix, toOwnedBytes,
  type EditMime, type ExternalImageFetchResult,
} from '../../../../common/index.ts';
import { openaiResponsesStreamErrorMessage } from '../../lib/errors.ts';
import type {
  HostedToolHistoryExpansion, HostedToolPrepareResult, HostedToolProducerContext,
  HostedToolProgressEvent, HostedToolRegistration, HostedToolSlotReturn,
} from './index.ts';
import {
  createLazyText, decodeForgivingBase64, encodeHex, isJsonObject, isLazyText, isTextValue,
  isTextValueNonEmpty, lazy, matchInlineDataUrlPrefix, readLazyBase64Bytes, readLazyBase64PrefixBytes,
  readSafeJsonInteger, strictBinaryLazyBase64DecodedByteLength, unspillLazyFields,
  type ExternalBlobRef, type LazyText, type LazyTextBlobStore, type TextValue,
} from '@floway-dev/json-shared';
import { getHeader, isStream, type HttpHeaders } from '@floway-dev/pipeline';
import { dimensionsFromBytes, sleep, type ImageProcessor } from '@floway-dev/platform';
import { isImageMediaType, mediaTypeEssence, type OpenAIErrorBodyEx, type UploadedFile } from '@floway-dev/protocols/common';
import {
  isOpenAIImagesCompletedEvent, isOpenAIImagesErrorEvent, isOpenAIImagesPartialImageEvent,
  type OpenAIImagesEditsRequest, type OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import {
  collectOpenAIResponsesToolEntries, createRandomOpenAIResponsesItemId,
  type CanonicalOpenAIResponsesInputItem, type OpenAIResponsesFunctionTool, type OpenAIResponsesImageGenerationTool,
  type OpenAIResponsesInputImageGenerationCall, type OpenAIResponsesOutputImageGenerationCall, type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import type { OperationError } from '@floway-dev/upstream';

const SHIM_TOOL_NAME = 'image_generation';
const DEFAULT_IMAGE_MODEL = 'gpt-image-2';
const IMAGE_ITERATION_CAP = 10;
const RETRY_CAP_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 50 * 1024 * 1024;
const RETRYABLE_IMAGE_ERROR_CODES = new Set(['EngineOverloaded', 'server_error', 'image_generation_server_error', 'image_generation_failed']);
const INVALID_REMOTE_IMAGE_MESSAGE = "The image data you provided does not represent a valid image. Please check your input and try again with one of the supported image formats: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].";
const REMOTE_IMAGE_TIMEOUT_MESSAGE = 'Unable to download content from the provided URL before the timeout. Check that the URL is publicly accessible and responds promptly, or upload the file and provide a file_id instead.';

// The declaration order is also the diagnostic order for an invalid tool.
// https://developers.openai.com/api/docs/guides/tools-image-generation
const imageChoices = {
  size: ['1024x1024', '1024x1536', '1536x1024', 'auto'],
  quality: ['low', 'medium', 'high', 'auto'],
  background: ['transparent', 'opaque', 'auto'],
  output_format: ['png', 'jpeg'],
  moderation: ['auto', 'low'],
  action: ['generate', 'edit', 'auto'],
  input_fidelity: ['high', 'low'],
} as const satisfies Partial<Record<keyof OpenAIResponsesImageGenerationTool, readonly string[]>>;

type ImageChoice = keyof typeof imageChoices;
type ImageOptions = { readonly [K in ImageChoice]: (typeof imageChoices)[K][number] };
const choiceKeys = Object.keys(imageChoices) as ImageChoice[];
const KNOWN_TOOL_FIELDS = new Set(['type', 'model', ...choiceKeys, 'output_compression', 'partial_images', 'input_image_mask']);

type InvalidRequest = Extract<HostedToolPrepareResult, { readonly type: 'invalid-request' }>;
type ImageSource =
  | { readonly kind: 'eager'; readonly bytes: Uint8Array<ArrayBuffer>; readonly mimeType: string }
  | { readonly kind: 'lazy'; readonly lazyBase64: LazyText; readonly byteLength: number; readonly mimeType: string };
interface RemoteImageSource {
  readonly wireUrl: string;
  readonly invalidUrlParam: string;
  readonly afterMaterializationError?: InvalidRequest;
}
type ImageSourceReference = ImageSource | RemoteImageSource;
interface ImageGenerationConfig extends Partial<ImageOptions> {
  readonly model: string;
  readonly output_compression?: number;
  readonly partial_images?: number;
  readonly mask?: ImageSourceReference;
  readonly action: ImageOptions['action'];
}
type RemoteImageFailure = Exclude<ExternalImageFetchResult, { readonly type: 'success' }> | { readonly type: 'invalid-image' | 'aggregate-too-large' };
interface ImageError { readonly type: string; readonly code: string | null; readonly message: string; readonly retryable: boolean }
interface EchoFields { output_format?: 'png' | 'jpeg'; quality?: 'low' | 'medium' | 'high'; background?: 'transparent' | 'opaque'; size?: string }
type ImageOutcome = { readonly ok: true; readonly b64: string; readonly echo: EchoFields } | { readonly ok: false; readonly error: ImageError };

const invalidRequest = (message: string, param: string | null, code: string | null, errorType?: string): InvalidRequest => ({
  type: 'invalid-request', message, param, code, ...(errorType === undefined ? {} : { errorType }),
});
const isInvalidRequest = (value: unknown): value is InvalidRequest => isJsonObject(value) && value.type === 'invalid-request';
const REMOTE_MASK_ERROR = invalidRequest('There was an issue with your request. Please check your inputs and try again', null, null, 'invalid_request_error');
const invalidRemoteUrlError = (param: string): InvalidRequest =>
  invalidRequest(`Invalid '${param}'. Expected a valid URL, but got a value with an invalid format.`, param, 'invalid_value');
const invalidValueError = (param: string, value: unknown, allowed: Iterable<string>): InvalidRequest =>
  invalidRequest(`Invalid value: ${JSON.stringify(value)}. Supported values are: ${[...allowed].map(v => `'${v}'`).join(', ')}.`, param, 'invalid_value');
const outputFormatMime = (fmt: string | null | undefined): string => (fmt === 'jpeg' ? 'image/jpeg' : fmt === 'webp' ? 'image/webp' : 'image/png');
const isHostedImageGenerationTool = (tool: OpenAIResponsesTool<TextValue>): tool is OpenAIResponsesImageGenerationTool<TextValue> =>
  tool.type === 'image_generation';
const isRemoteImageSource = (source: ImageSourceReference): source is RemoteImageSource => 'wireUrl' in source;
const abortedSlot = (reason?: unknown): HostedToolSlotReturn => ({ aborted: true, ...(reason === undefined ? {} : { reason }) });

const parseDataUrlHeader = (header: string): { readonly suppliedMimeType: string; readonly isBase64: boolean } | null => {
  if (header.length < 6 || header.slice(0, 5).toLowerCase() !== 'data:' || !header.endsWith(',')) return null;
  const meta = header.slice(5, -1);
  const semi = meta.indexOf(';');
  return semi === -1
    ? { suppliedMimeType: meta, isBase64: false }
    : { suppliedMimeType: meta.slice(0, semi), isBase64: meta.slice(meta.lastIndexOf(';') + 1).toLowerCase() === 'base64' };
};

const splitDataUrl = (value: TextValue):
  | { readonly kind: 'data'; readonly suppliedMimeType: string; readonly isBase64: boolean; readonly body: TextValue }
  | { readonly kind: 'not-data' | 'malformed' | 'unspill' } => {
  if (typeof value === 'string') {
    if (value.slice(0, 5).toLowerCase() !== 'data:') return { kind: 'not-data' };
    const comma = value.indexOf(',');
    const parsed = comma === -1 ? null : parseDataUrlHeader(value.slice(0, comma + 1));
    return parsed === null ? { kind: 'malformed' } : { kind: 'data', ...parsed, body: value.slice(comma + 1) };
  }
  const first = value.chunks[0];
  if (first === undefined) return { kind: 'malformed' };
  if (first.kind === 'blob') return first.blob.encoding === 'utf8' ? { kind: 'unspill' } : { kind: 'not-data' };
  if (/^https?:\/\//i.test(first.text)) return { kind: 'unspill' };
  const secondIsUtf8Blob = value.chunks[1]?.kind === 'blob' && value.chunks[1].blob.encoding === 'utf8';
  if (first.text.slice(0, 5).toLowerCase() !== 'data:') {
    const lower = first.text.toLowerCase();
    return secondIsUtf8Blob && ('data:'.startsWith(lower) || 'http://'.startsWith(lower) || 'https://'.startsWith(lower))
      ? { kind: 'unspill' }
      : { kind: 'not-data' };
  }
  const comma = first.text.indexOf(',');
  if (comma === -1) return secondIsUtf8Blob ? { kind: 'unspill' } : { kind: 'malformed' };
  const parsed = parseDataUrlHeader(first.text.slice(0, comma + 1));
  if (parsed === null) return { kind: 'malformed' };
  const tail = first.text.slice(comma + 1);
  return {
    kind: 'data',
    ...parsed,
    body: createLazyText([...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []), ...value.chunks.slice(1)]),
  };
};

const decodeBase64Payload = (body: TextValue, mimeType: string, cache?: Map<string, ImageSource | null>): ImageSource | null | 'unspill' => {
  if (isLazyText(body)) {
    const byteLength = strictBinaryLazyBase64DecodedByteLength(body);
    return byteLength === null ? 'unspill' : { kind: 'lazy', lazyBase64: body, byteLength, mimeType };
  }
  const cacheKey = `${mimeType}\u0000${body}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey) ?? null;
  try {
    const decoded: ImageSource = { kind: 'eager', bytes: toOwnedBytes(decodeForgivingBase64(body)), mimeType };
    cache?.set(cacheKey, decoded);
    return decoded;
  } catch {
    cache?.set(cacheKey, null);
    return null;
  }
};

type InputImageParseFailure = {
  readonly ok: false;
  readonly reason: 'invalid_format' | 'missing_base64_separator' | 'unsupported_mime' | 'invalid_base64';
  readonly mimeType?: string;
};

const parseInputImageDataUrl = (
  value: TextValue,
  cache?: Map<string, ImageSource | null>,
): { readonly ok: true; readonly source: ImageSource } | InputImageParseFailure | 'unspill' => {
  const split = splitDataUrl(value);
  if (split.kind === 'unspill') return 'unspill';
  if (split.kind !== 'data') return { ok: false, reason: 'invalid_format' };
  const mimeType = mediaTypeEssence(split.suppliedMimeType);
  if (!isImageMediaType(mimeType) || mimeType === null) return { ok: false, reason: 'unsupported_mime', mimeType: split.suppliedMimeType };
  if (!split.isBase64) return { ok: false, reason: 'missing_base64_separator' };
  const source = decodeBase64Payload(split.body, mimeType, cache);
  return source === 'unspill' ? 'unspill' : source === null ? { ok: false, reason: 'invalid_base64' } : { ok: true, source };
};

const parseInlineImage = (value: TextValue, fallbackMime = 'image/png', cache?: Map<string, ImageSource | null>): ImageSource | null | 'unspill' => {
  if (typeof value === 'string' && /^https?:\/\//i.test(value)) return null;
  const split = splitDataUrl(value);
  if (split.kind === 'unspill') return 'unspill';
  if (split.kind === 'malformed') return null;
  if (split.kind === 'data') {
    return split.isBase64 ? decodeBase64Payload(split.body, mediaTypeEssence(split.suppliedMimeType) ?? fallbackMime, cache) : null;
  }
  return decodeBase64Payload(value, fallbackMime, cache);
};

const imageParameters = (prompt: string, config: ImageGenerationConfig) => ({
  prompt,
  n: 1,
  ...(config.size !== undefined ? { size: config.size } : {}),
  ...(config.quality !== undefined ? { quality: config.quality } : {}),
  ...(config.output_format !== undefined ? { output_format: config.output_format } : {}),
  ...(config.background !== undefined ? { background: config.background } : {}),
  ...(config.moderation !== undefined ? { moderation: config.moderation } : {}),
  ...(config.output_compression !== undefined ? { output_compression: config.output_compression } : {}),
});

const buildPreparedEditsRequest = async (
  prompt: string,
  config: Omit<ImageGenerationConfig, 'mask'> & { readonly mask?: ImageSource },
  sources: readonly ImageSource[],
  stream: boolean,
  imageProcessor: ImageProcessor,
  fileStore: LazyTextBlobStore,
): Promise<OpenAIImagesEditsRequest> => {
  const sniffedByLazyKey = new Map<string, Promise<string | null>>();
  const transcodedByKey = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  const bySource = new Map<ImageSource, Promise<(stem: string) => UploadedFile>>();

  const prepareSource = (source: ImageSource): Promise<(stem: string) => UploadedFile> => {
    const cached = bySource.get(source);
    if (cached !== undefined) return cached;
    const pending = (async (): Promise<(stem: string) => UploadedFile> => {
      const lazyKey = source.kind === 'lazy'
        ? source.lazyBase64.chunks.map(c => (c.kind === 'inline' ? `i:${c.text}` : `b:${c.blob.fileKey}\0${c.blob.encoding}\0${c.blob.rawByteLength}`)).join('\u0001')
        : undefined;
      let sniff = lazyKey === undefined ? undefined : sniffedByLazyKey.get(lazyKey);
      if (source.kind === 'lazy' && sniff === undefined) {
        sniff = readLazyBase64PrefixBytes(source.lazyBase64, IMAGE_HEADER_SNIFF_BYTES, fileStore).then(sniffImageMimeFromPrefix);
        sniffedByLazyKey.set(lazyKey!, sniff);
      }
      const sniffedMime = source.kind === 'lazy' ? await sniff! : sniffImageMimeFromPrefix(source.bytes);

      const effectiveMime = sniffedMime ?? source.mimeType;
      const supportedMime = editSupportedMime(effectiveMime);
      if (supportedMime !== null) {
        const ext = editFileExt(supportedMime);
        return source.kind === 'lazy'
          ? stem => ({ name: `${stem}.${ext}`, mediaType: supportedMime, lazyBase64: source.lazyBase64, byteLength: source.byteLength })
          : stem => ({ name: `${stem}.${ext}`, mediaType: supportedMime, bytes: source.bytes });
      }

      const onlyChunk = source.kind === 'lazy' && source.lazyBase64.chunks.length === 1 ? source.lazyBase64.chunks[0] : undefined;
      const singleBlob: ExternalBlobRef | null = onlyChunk?.kind === 'blob' && onlyChunk.blob.encoding === 'base64-binary' ? onlyChunk.blob : null;
      let contentKey: string;
      let preloadedBytes: Uint8Array<ArrayBuffer> | undefined;
      if (singleBlob !== null) {
        if (singleBlob.textHash === undefined) throw new Error(`External lazy-text image blob missing textHash: ${singleBlob.fileKey}`);
        contentKey = `${effectiveMime}\u0000blob:${singleBlob.textHash}`;
      } else {
        preloadedBytes = source.kind === 'eager' ? source.bytes : toOwnedBytes(await readLazyBase64Bytes(source.lazyBase64, fileStore));
        contentKey = `${effectiveMime}\u0000${encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', preloadedBytes)))}`;
      }

      // https://github.com/openai/openai-node/blob/ec2f57fd0d66e94782656b986d7b3eb03225369c/src/resources/images.ts#L560-L572
      let transcoded = transcodedByKey.get(contentKey);
      if (transcoded === undefined) {
        const rawPromise = preloadedBytes !== undefined ? Promise.resolve(preloadedBytes) : (source.kind === 'eager' ? Promise.resolve(source.bytes) : readLazyBase64Bytes(source.lazyBase64, fileStore));
        transcoded = rawPromise.then(raw => imageProcessor.compressToWebp(raw, null)).then(toOwnedBytes);
        transcodedByKey.set(contentKey, transcoded);
      }
      const webpBytes = await transcoded;
      const webpMime: EditMime = 'image/webp';
      return stem => ({ name: `${stem}.webp`, mediaType: webpMime, bytes: webpBytes });
    })();
    bySource.set(source, pending);
    return pending;
  };

  const [preparedSources, preparedMask] = await Promise.all([
    Promise.all(sources.map(prepareSource)),
    config.mask === undefined ? Promise.resolve(undefined) : prepareSource(config.mask),
  ]);
  return {
    images: preparedSources.map((makeFile, index) => ({ type: 'upload' as const, file: makeFile(`image_${index}`) })),
    ...(preparedMask === undefined ? {} : { mask: { type: 'upload' as const, file: preparedMask('mask') } }),
    parameters: {
      ...imageParameters(prompt, config),
      ...(config.input_fidelity === undefined ? {} : { input_fidelity: config.input_fidelity }),
      ...(stream && config.partial_images !== undefined ? { stream: true, partial_images: config.partial_images } : {}),
    },
  };
};

const integerInRange = (value: unknown, param: string, min: number, max: number): number | undefined | InvalidRequest => {
  if (value === undefined || value === null) return undefined;
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined) return invalidRequest(`Invalid value: ${JSON.stringify(value)}. Expected an integer in [${min}, ${max}].`, param, 'invalid_value');
  if (parsed < min) return invalidRequest(`Invalid value: ${parsed}. Expected an integer >= ${min}.`, param, 'integer_below_min_value');
  if (parsed > max) return invalidRequest(`Invalid value: ${parsed}. Expected an integer <= ${max}.`, param, 'integer_above_max_value');
  return parsed;
};

// https://developers.openai.com/api/docs/guides/tools-image-generation
const validateHostedImageGenerationEntry = (tool: OpenAIResponsesImageGenerationTool<TextValue>, toolPath: string): ImageGenerationConfig | InvalidRequest => {
  const path = (field: string): string => `${toolPath}.${field}`;
  for (const key of Object.keys(tool)) {
    if (!KNOWN_TOOL_FIELDS.has(key) && (tool as Record<string, unknown>)[key] !== undefined) {
      return invalidRequest(`Unknown parameter: '${path(key)}'.`, path(key), 'unknown_parameter');
    }
  }
  const modelRaw = tool.model;
  if (modelRaw !== undefined && modelRaw !== null && (typeof modelRaw !== 'string' || modelRaw.length === 0)) {
    return invalidRequest(`Invalid value: ${JSON.stringify(modelRaw)}. Expected a non-empty model id.`, path('model'), 'invalid_value');
  }
  const choices: Record<string, string> = {};
  for (const key of choiceKeys) {
    const value = tool[key];
    const allowed: readonly string[] = imageChoices[key];
    if (value == null) continue;
    if (typeof value !== 'string' || !allowed.includes(value)) return invalidValueError(path(key), value, allowed);
    choices[key] = value;
  }
  const compression = integerInRange(tool.output_compression, path('output_compression'), 0, 100);
  if (isInvalidRequest(compression)) return compression;
  const partialImages = integerInRange(tool.partial_images, path('partial_images'), 0, 3);
  if (isInvalidRequest(partialImages)) return partialImages;

  // https://github.com/openai/openai-openapi/blob/5162af98d3147432c14680df789e8e12d4891e6b/openapi.yaml#L51524-L51539
  const maskField = tool.input_image_mask;
  let mask: ImageSourceReference | undefined;
  if (maskField !== undefined && maskField !== null) {
    if (!isJsonObject(maskField)) return invalidValueError(path('input_image_mask'), maskField, ['{ image_url }']);
    const fileIdError = typeof maskField.file_id === 'string' && maskField.file_id.length > 0
      ? invalidRequest('Floway cannot resolve input_image_mask.file_id; remove file_id and provide image_url alone.', path('input_image_mask.file_id'), 'unsupported_image_source')
      : undefined;
    const rawMaskUrl = maskField.image_url;
    if (!isTextValue(rawMaskUrl) || !isTextValueNonEmpty(rawMaskUrl)) {
      return fileIdError ?? invalidValueError(path('input_image_mask'), maskField, ['{ image_url }']);
    }
    if (typeof rawMaskUrl === 'string' && /^https?:\/\//i.test(rawMaskUrl)) {
      mask = { wireUrl: rawMaskUrl, invalidUrlParam: path('input_image_mask.image_url'), ...(fileIdError === undefined ? {} : { afterMaterializationError: fileIdError }) };
    } else {
      const parsedMask = parseInlineImage(rawMaskUrl, 'image/png');
      if (parsedMask === 'unspill') throw new Error('Unspilled LazyText required in image_generation input_image_mask.image_url');
      if (parsedMask === null) {
        return invalidRequest('image_generation input_image_mask.image_url must contain valid base64 image data.', path('input_image_mask.image_url'), 'invalid_value');
      }
      if (fileIdError !== undefined) return fileIdError;
      mask = parsedMask;
    }
  }

  const typedChoices = choices as Partial<ImageOptions>;
  return {
    ...typedChoices,
    model: modelRaw ?? DEFAULT_IMAGE_MODEL,
    ...(compression !== undefined ? { output_compression: compression } : {}),
    ...(partialImages !== undefined ? { partial_images: partialImages } : {}),
    ...(mask !== undefined ? { mask } : {}),
    action: typedChoices.action ?? 'auto',
  };
};

const buildImageGenerationFunctionTool = (_canonical: OpenAIResponsesImageGenerationTool<TextValue>, name: string): OpenAIResponsesFunctionTool => ({
  type: 'function',
  name,
  description:
    'Generate an image from a text description, or edit an attached image per instructions. Use it whenever the user asks for a picture, drawing, illustration, photo, diagram, or any visual, or wants to modify an attached image. Generate directly without asking for confirmation, and do not describe or comment on the image after generating it.',
  parameters: {
    type: 'object',
    properties: { prompt: { type: 'string', description: 'Detailed description of the image to generate or the edit to perform.' } },
    required: [],
    additionalProperties: false,
  },
  strict: false,
});

const remoteInputError = (source: RemoteImageSource, failure: RemoteImageFailure): InvalidRequest => {
  if (failure.type === 'invalid-url') return invalidRemoteUrlError(source.invalidUrlParam);
  if (failure.type === 'invalid-image' || failure.type === 'empty-body') return invalidRequest(INVALID_REMOTE_IMAGE_MESSAGE, 'input', 'invalid_value');
  if (failure.type === 'timeout') return invalidRequest(REMOTE_IMAGE_TIMEOUT_MESSAGE, 'url', 'invalid_value');
  const status = failure.type === 'http-error' || failure.type === 'invalid-redirect' ? failure.status : undefined;
  return invalidRequest(status === undefined ? 'Error while downloading file.' : `Error while downloading file. Upstream status code: ${status}.`, 'url', 'invalid_value');
};

const createImageOperationResolver = (config: ImageGenerationConfig) => {
  const decodedSources = new Map<string, ImageSource | null>();
  return (input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): {
    readonly action: 'generate' | 'edit';
    readonly sources: readonly ImageSourceReference[];
    readonly allSources: readonly ImageSourceReference[];
  } | InvalidRequest => {
    const sources: ImageSourceReference[] = [];
    let gatewayFileIdError: InvalidRequest | undefined;

    for (const [inputIndex, item] of input.entries()) {
      const content = item.type === 'message' ? item.content : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
      if (Array.isArray(content)) {
        const field = item.type === 'message' ? 'content' : 'output';
        for (const [contentIndex, block] of content.entries()) {
          if (block.type !== 'input_image') continue;
          const path = `input[${inputIndex}].${field}[${contentIndex}]`;
          const rawImageUrl = block.image_url;
          const hasImageUrl = isTextValue(rawImageUrl) && isTextValueNonEmpty(rawImageUrl);
          const fileId = typeof block.file_id === 'string' && block.file_id.length > 0 ? block.file_id : null;
          if (hasImageUrl && fileId !== null) {
            return invalidRequest(`Mutually exclusive parameters: '${path}'. Ensure you are only providing one of: 'file_id' or 'image_url'.`, path, 'mutually_exclusive_parameters');
          }
          if (hasImageUrl) {
            if (typeof rawImageUrl === 'string' && /^https?:\/\//i.test(rawImageUrl)) {
              sources.push({ wireUrl: rawImageUrl, invalidUrlParam: `${path}.image_url` });
              continue;
            }
            const parsed = parseInputImageDataUrl(rawImageUrl, decodedSources);
            if (parsed === 'unspill') throw new Error(`Unspilled LazyText required in image_generation ${path}.image_url`);
            if (!parsed.ok) {
              const imagePath = `${path}.image_url`;
              if (parsed.reason === 'invalid_format') return invalidRemoteUrlError(imagePath);
              const detail = parsed.reason === 'missing_base64_separator'
                ? "a value without the ';base64' separator."
                : parsed.reason === 'unsupported_mime' ? `unsupported MIME type '${parsed.mimeType ?? ''}'.` : 'an invalid base64-encoded value.';
              return invalidRequest(`Invalid '${imagePath}'. Expected a base64-encoded data URL with an image MIME type (e.g. 'data:image/png;base64,aW1nIGJ5dGVzIGhlcmU='), but got ${detail}`, imagePath, 'invalid_value');
            }
            sources.push(parsed.source);
            continue;
          }
          if (fileId !== null) {
            gatewayFileIdError ??= invalidRequest(
              "Floway cannot use file IDs as edit sources; provide an inline image data URL or set image_generation.action to 'generate'.",
              `${path}.file_id`, 'unsupported_image_source',
            );
          } else {
            return invalidRequest(`Missing mutually exclusive parameters: '${path}'. Ensure you are providing exactly one of: 'file_id' or 'image_url'.`, path, 'missing_mutually_exclusive_parameters');
          }
        }
      }
      if (item.type === 'image_generation_call' && isTextValue(item.result) && isTextValueNonEmpty(item.result)) {
        const parsed = parseInlineImage(item.result, outputFormatMime(item.output_format), decodedSources);
        if (parsed === 'unspill') throw new Error(`Unspilled LazyText required in image_generation input[${inputIndex}].result`);
        if (parsed === null) throw new Error(`Stored image_generation_call at input[${inputIndex}] contains invalid result bytes.`);
        sources.push(parsed);
      }
    }

    if (gatewayFileIdError !== undefined && config.action !== 'generate') return gatewayFileIdError;
    const hasEditContext = sources.length > 0 || config.mask !== undefined;
    if (config.action === 'edit' && !hasEditContext) {
      return invalidRequest("ImageGenTool action 'edit' requires an image, mask, or previous context", 'input', null, 'image_generation_user_error');
    }
    const action = config.action === 'edit' || (config.action === 'auto' && hasEditContext) ? 'edit' : 'generate';
    return {
      action,
      sources: action === 'edit' ? (sources.length === 0 && config.mask !== undefined ? [config.mask] : sources) : [],
      allSources: sources,
    };
  };
};

const isRetryableImageError = (code: string | null, type?: string): boolean =>
  (code !== null && RETRYABLE_IMAGE_ERROR_CODES.has(code)) || (type !== undefined && RETRYABLE_IMAGE_ERROR_CODES.has(type));
const makeImageError = (message: string, code: string | null = 'server_error', type = 'image_generation_error'): ImageError => ({
  type, code, message, retryable: isRetryableImageError(code, type),
});

const extractEcho = (source: unknown): EchoFields => {
  if (!isJsonObject(source)) return {};
  const echo: EchoFields = {};
  if (source.output_format === 'png' || source.output_format === 'jpeg') echo.output_format = source.output_format;
  if (source.quality === 'low' || source.quality === 'medium' || source.quality === 'high') echo.quality = source.quality;
  if (source.background === 'transparent' || source.background === 'opaque') echo.background = source.background;
  if (typeof source.size === 'string') echo.size = source.size;
  return echo;
};

const imageOutcomeFromOperationError = (error: Extract<OperationError<OpenAIErrorBodyEx>, { readonly kind: 'protocol' | 'raw' }>): ImageOutcome => {
  const { status } = error.head;
  const errObj = error.kind === 'protocol'
    ? error.error.error
    : error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error) ? error.body.value.error : undefined;
  const type = typeof errObj?.type === 'string' ? errObj.type : 'image_generation_error';
  const code = typeof errObj?.code === 'string' || errObj?.code === null ? errObj.code : (status >= 500 ? 'server_error' : null);
  const message = typeof errObj?.message === 'string' ? errObj.message : `Image backend returned HTTP ${status}`;
  return { ok: false, error: makeImageError(message, code, type) };
};

// https://github.com/openai/openai-python/blob/d76d8c11c1da9f97aa8a0aaee8ccd44d2bc8f5e7/src/openai/_base_client.py#L789
const parseRetryAfterMs = (headers: HttpHeaders): number | null => {
  for (const name of ['retry-after-ms', 'x-ms-retry-after-ms']) {
    const raw = getHeader(headers, name);
    const ms = raw === undefined ? NaN : Number(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const ra = getHeader(headers, 'retry-after');
  if (ra !== undefined) {
    const seconds = Number(ra);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
    const delta = Date.parse(ra) - Date.now();
    if (delta > 0) return delta;
  }
  return null;
};

const imageReplayInputs = (item: Pick<OpenAIResponsesInputImageGenerationCall<TextValue>, 'action' | 'revised_prompt' | 'size' | 'quality' | 'output_format' | 'background'>) => ({
  action: item.action, revised_prompt: item.revised_prompt, size: item.size, quality: item.quality, output_format: item.output_format, background: item.background,
});

const imageTerminal = (id: string, prompt: string, action: 'generate' | 'edit', outcome: ImageOutcome): Extract<HostedToolSlotReturn, { readonly item: unknown }> => {
  const item: OpenAIResponsesOutputImageGenerationCall = outcome.ok
    ? { type: 'image_generation_call', id, status: 'completed', action, result: outcome.b64, revised_prompt: prompt, ...outcome.echo }
    : { type: 'image_generation_call', id, status: 'failed', result: null, revised_prompt: prompt, error: { message: outcome.error.message, code: outcome.error.code, type: outcome.error.type, param: null } };
  return { item, replayData: imageReplayInputs(item) };
};

const runImageSubRequestWithRetries = async function* (args: {
  readonly id: string;
  readonly prompt: string;
  readonly action: 'generate' | 'edit';
  readonly sources: readonly ImageSource[];
  readonly config: Omit<ImageGenerationConfig, 'mask'> & { readonly mask?: ImageSource };
  readonly producerCtx: HostedToolProducerContext;
}): AsyncGenerator<HostedToolProgressEvent, HostedToolSlotReturn> {
  const { id, prompt, action, sources, config, producerCtx } = args;
  const { signal, services } = producerCtx.producer;
  const wantsPartials = (config.partial_images ?? 0) > 0;
  const serverFailure = (error: unknown) =>
    imageTerminal(id, prompt, action, { ok: false, error: makeImageError(error instanceof Error ? error.message : String(error), 'server_error', 'server_error') });

  try {
    if (signal.aborted) return abortedSlot(signal.reason);
    const editRequest = action === 'edit'
      ? await buildPreparedEditsRequest(prompt, config, sources, wantsPartials, services.imageProcessor, services.fileStore)
      : undefined;
    const generationsPayload: OpenAIImagesGenerationsPayload | undefined = action === 'edit'
      ? undefined
      : { ...imageParameters(prompt, config), ...(wantsPartials ? { stream: true, partial_images: config.partial_images } : {}) };

    for (let retry = 0; ; retry += 1) {
      if (signal.aborted) return abortedSlot(signal.reason);
      const sub = editRequest !== undefined
        ? await producerCtx.openSubRequest('openaiImagesEdits', { modelId: config.model, payload: editRequest })
        : await producerCtx.openSubRequest('openaiImagesGenerations', { modelId: config.model, payload: generationsPayload! });

      let retryDelayMs: number | null = null;
      try {
        const { response } = sub.response;
        if (response.ok) {
          const { body } = response.value;
          if (isStream(body)) {
            const reader = producerCtx.producer.open(body);
            let finalB64: string | undefined;
            let finalEcho: EchoFields = {};
            let terminalError: ImageError | null = null;
            try {
              for await (const item of reader) {
                if (!item.ok) {
                  if (isAbortedOperationStreamError(item.error) || signal.aborted) {
                    return abortedSlot(abortedOperationStreamReason(item.error) ?? (signal.aborted ? signal.reason : undefined));
                  }
                  return imageTerminal(id, prompt, action, { ok: false, error: makeImageError(openaiResponsesStreamErrorMessage(item.error)) });
                }
                if (terminalError !== null) continue;
                const { event } = item.value;
                if (isOpenAIImagesPartialImageEvent(event)) {
                  yield {
                    type: 'response.image_generation_call.partial_image',
                    partial_image_index: readSafeJsonInteger(event.partial_image_index) ?? 0,
                    partial_image_b64: typeof event.b64_json === 'string' ? event.b64_json : '',
                    ...extractEcho(event),
                  };
                } else if (isOpenAIImagesCompletedEvent(event)) {
                  finalB64 = typeof event.b64_json === 'string' ? event.b64_json : undefined;
                  finalEcho = extractEcho(event);
                } else if (isOpenAIImagesErrorEvent(event)) {
                  const errObj = isJsonObject(event.error) ? event.error : undefined;
                  terminalError = makeImageError(
                    typeof errObj?.message === 'string' ? errObj.message : 'Image backend stream reported an error.',
                    typeof errObj?.code === 'string' ? errObj.code : 'server_error',
                    typeof errObj?.type === 'string' ? errObj.type : 'image_generation_error',
                  );
                }
              }
            } finally {
              reader.discard();
            }
            if (signal.aborted) return abortedSlot(signal.reason);
            return imageTerminal(id, prompt, action, terminalError !== null
              ? { ok: false, error: terminalError }
              : finalB64 === undefined
                ? { ok: false, error: makeImageError('Image backend stream ended without a completed image.') }
                : { ok: true, b64: finalB64, echo: finalEcho });
          }
          if (signal.aborted) return abortedSlot(signal.reason);
          const b64 = Array.isArray(body.data) && typeof body.data[0]?.b64_json === 'string' ? body.data[0].b64_json : null;
          return imageTerminal(id, prompt, action, b64 === null
            ? { ok: false, error: makeImageError('Image backend response did not contain image bytes.') }
            : { ok: true, b64, echo: extractEcho(body) });
        }

        const { error } = response;
        if (error.kind === 'aborted') return abortedSlot(error.reason);
        if (signal.aborted) return abortedSlot(signal.reason);
        if (error.kind === 'transport') return serverFailure(error.error);
        if (error.head.status !== 429 || retry >= MAX_RATE_LIMIT_RETRIES) {
          return imageTerminal(id, prompt, action, imageOutcomeFromOperationError(error));
        }

        const base = 1000 * 2 ** retry;
        retryDelayMs = Math.min(parseRetryAfterMs(error.head.headers) ?? (base + Math.random() * base * 0.25), RETRY_CAP_MS);
      } finally {
        sub.release();
      }
      await sleep(retryDelayMs, signal);
    }
  } catch (error) {
    return signal.aborted ? abortedSlot(signal.reason) : serverFailure(error);
  }
};

const expandImageGenerationCall = (item: OpenAIResponsesInputImageGenerationCall<TextValue>, replay?: { readonly data: unknown }): HostedToolHistoryExpansion => {
  if (replay !== undefined && !isJsonObject(replay.data)) throw new TypeError('Invalid image generation replay data');
  const id = item.id !== undefined && item.id.length > 0 ? item.id : createRandomOpenAIResponsesItemId('image_generation_call');
  const revisedPrompt = typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined;
  const output = item.status === 'failed'
    ? JSON.stringify({
        ok: false,
        error: makeImageError(
          item.error?.message ?? 'Image generation failed.',
          item.error?.code !== undefined ? item.error.code : 'server_error',
          item.error?.type ?? 'image_generation_error',
        ),
      })
    : JSON.stringify({ ok: true, status: 'completed', id });
  const feedback: HostedToolHistoryExpansion['feedback'] = [];
  if (item.status !== 'failed' && isTextValue(item.result) && isTextValueNonEmpty(item.result)) {
    const mime = outputFormatMime(item.output_format);
    const imageUrl = matchInlineDataUrlPrefix(item.result) !== null ? item.result : lazy`data:${mime};base64,${item.result}`;
    feedback.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Generated image:' }, { type: 'input_image', image_url: imageUrl, detail: 'auto' }] });
  }
  return replay !== undefined && isEqual(replay.data, imageReplayInputs(item))
    ? { callSource: 'replay', output, feedback }
    : { callSource: 'synthesized', synthesizedCall: { callId: `cc_from_${id}`, arguments: JSON.stringify({ prompt: revisedPrompt ?? '' }) }, output, feedback };
};

export const imageGenerationHostedTool: HostedToolRegistration = async ({ payload, model, scope, targetApi }) => {
  if (targetApi === 'openaiResponses' && model.options.openaiResponsesImageGeneration !== 'shim') return { type: 'inactive' };

  const initialDeclarations = collectOpenAIResponsesToolEntries(payload);
  const hasHostedTool = initialDeclarations.some(entry => isHostedImageGenerationTool(entry.tool));
  const hasReplayInput = payload.input.some(item => item.type === 'image_generation_call');
  if (!hasHostedTool && !hasReplayInput) return { type: 'inactive' };

  const unspilledPayload = await unspillLazyFields(payload, scope.services.fileStore, (parent, key) => {
    if (parent.type === 'image_generation_call' && key === 'revised_prompt') return true;
    if (!hasHostedTool) return false;
    if (parent.type === 'input_image' && key === 'image_url') return isLazyText(parent[key]) && parseInputImageDataUrl(parent[key]) === 'unspill';
    if (parent.type === 'image_generation_call' && key === 'result') {
      return isLazyText(parent[key]) && parseInlineImage(parent[key], outputFormatMime(typeof parent.output_format === 'string' ? parent.output_format : undefined)) === 'unspill';
    }
    if (parent.type === 'image_generation' && key === 'input_image_mask') {
      return isJsonObject(parent[key]) && isLazyText(parent[key].image_url) && parseInlineImage(parent[key].image_url, 'image/png') === 'unspill';
    }
    return false;
  });
  const unspilledPayloadField = unspilledPayload === payload ? {} : { payload: unspilledPayload };
  const expandHistoryItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>, replay?: { readonly data: unknown }) =>
    (item.type === 'image_generation_call' ? expandImageGenerationCall(item, replay) : undefined);

  if (!hasHostedTool) return { type: 'active', baseToolName: SHIM_TOOL_NAME, ...unspilledPayloadField, expandHistoryItem };

  const declarations = unspilledPayload === payload ? initialDeclarations : collectOpenAIResponsesToolEntries(unspilledPayload);
  let config: ImageGenerationConfig | undefined;
  for (const { tool, path } of declarations) {
    if (!isHostedImageGenerationTool(tool)) continue;
    const validated = validateHostedImageGenerationEntry(tool, path);
    if (isInvalidRequest(validated)) return validated;
    config = validated;
  }
  if (config === undefined) return invalidRequest('No image_generation tool present.', 'tools', 'unknown_parameter');

  const initialOperation = createImageOperationResolver(config)(unspilledPayload.input);
  if (isInvalidRequest(initialOperation)) return initialOperation;

  const fetchExternalImage = createExternalImageFetcher(scope.services.externalResourceFetcher);
  const remoteCache = new Map<string, ImageSource>();
  const remoteByData = new Map<Uint8Array, ImageSource>();
  let remoteTotalBytes = 0;

  const materializeRemote = async (source: RemoteImageSource): Promise<ImageSource | RemoteImageFailure> => {
    const fetched = await fetchExternalImage(source.wireUrl, scope.signal);
    if (fetched.type !== 'success') return fetched;
    const existing = remoteByData.get(fetched.data);
    if (existing !== undefined) {
      remoteCache.set(source.wireUrl, existing);
      return existing;
    }
    const mimeType = dimensionsFromBytes(fetched.data) === null ? null : sniffImageMimeFromPrefix(fetched.data);
    if (mimeType === null) return { type: 'invalid-image' };
    if (remoteTotalBytes + fetched.data.byteLength > MAX_REMOTE_IMAGE_TOTAL_BYTES) return { type: 'aggregate-too-large' };
    remoteTotalBytes += fetched.data.byteLength;
    const resolved: ImageSource = { kind: 'eager', bytes: toOwnedBytes(fetched.data), mimeType };
    remoteByData.set(fetched.data, resolved);
    remoteCache.set(source.wireUrl, resolved);
    return resolved;
  };

  for (const source of initialOperation.allSources.filter(isRemoteImageSource)) {
    const resolved = await materializeRemote(source);
    if ('type' in resolved) return remoteInputError(source, resolved);
  }

  let mask = config.mask !== undefined && !isRemoteImageSource(config.mask) ? config.mask : undefined;
  if (config.mask !== undefined && isRemoteImageSource(config.mask)) {
    const resolvedMask = await materializeRemote(config.mask);
    if ('type' in resolvedMask) {
      return resolvedMask.type === 'invalid-url' ? invalidRemoteUrlError(config.mask.invalidUrlParam) : REMOTE_MASK_ERROR;
    }
    if (config.mask.afterMaterializationError !== undefined) return config.mask.afterMaterializationError;
    mask = resolvedMask;
  }

  const { mask: _unmaterializedMask, ...configWithoutMask } = config;
  const materializedConfig = { ...configWithoutMask, ...(mask === undefined ? {} : { mask }) };
  const resolveOperation = createImageOperationResolver(materializedConfig);
  let imageDispatchCount = 0;

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    ...unspilledPayloadField,
    expandHistoryItem,
    hosted: {
      hostedTypes: ['image_generation'],
      recognizeHostedTool: raw => (isHostedImageGenerationTool(raw) ? raw : undefined),
      buildFunctionTool: buildImageGenerationFunctionTool,
      dispatcher: ({ intercepted, currentInput, producerCtx }) => {
        const promptArg = typeof intercepted.parsedArguments?.prompt === 'string' ? intercepted.parsedArguments.prompt : '';
        const id = createRandomOpenAIResponsesItemId('image_generation_call');
        const operation = resolveOperation(currentInput);
        if (isInvalidRequest(operation)) throw new Error(`image_generation live source invariant violated after request validation: ${operation.message}`);
        const sources = operation.sources.map(source => {
          if (!isRemoteImageSource(source)) return source;
          const cached = remoteCache.get(source.wireUrl);
          if (cached === undefined) throw new Error('image_generation live source invariant violated after request validation: remote image URL was not materialized');
          return cached;
        });
        const budgetExhausted = imageDispatchCount >= IMAGE_ITERATION_CAP;
        if (!budgetExhausted) imageDispatchCount += 1;

        return {
          id,
          itemType: 'image_generation_call',
          async *run(): AsyncGenerator<HostedToolProgressEvent, HostedToolSlotReturn> {
            if (budgetExhausted) {
              return imageTerminal(id, promptArg, 'generate', {
                ok: false,
                error: makeImageError(`Image generation budget (${IMAGE_ITERATION_CAP} attempts) reached for this response. Summarize and finish without another image.`, 'tool_call_budget_exhausted'),
              });
            }
            return yield* runImageSubRequestWithRetries({ id, prompt: promptArg, action: operation.action, sources, config: materializedConfig, producerCtx });
          },
        };
      },
    },
  };
};
