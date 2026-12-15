import {
  bufferedBodyText,
  protocolError,
  toOwnedBytes,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentRpcErrorPayload,
} from './errors.ts';
import {
  createStream,
  deleteHeader,
  err,
  isStream,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeBase64,
  encodeHex,
  isImageMediaType,
  isJsonObject,
  isLazyText,
  isTextValue,
  mediaTypeEssence,
  strictBinaryLazyBase64DecodedByteLength,
  unspillLazyText,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobStore,
  type OpenAIErrorBodyEx,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentPartKind,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamItem,
  type OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';
import type {
  OperationError,
  OperationStreamError,
} from '@floway-dev/upstream';

type EditMime = 'image/png' | 'image/jpeg' | 'image/webp';

const EDIT_MIME_ALIASES: Readonly<Record<string, EditMime>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

const OPENAI_IMAGE_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536', 'auto']);

// Symbolic sizes defined by Gemini `ImageConfig.imageSize` / `ImageSize` enum.
// https://github.com/googleapis/js-genai/blob/a11cf4e586fca60afe848b6dd1d3403877e03e7e/src/types.ts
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
// https://github.com/googleapis/js-genai/blob/a11cf4e586fca60afe848b6dd1d3403877e03e7e/src/types.ts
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

const IMAGE_HEADER_SNIFF_BYTES = 12;

export const wantsGeminiImageOutput = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.generationConfig?.responseModalities ?? []).some(
    modality => typeof modality === 'string' && modality.toUpperCase() === 'IMAGE',
  );

const editSupportedMime = (mime: string): EditMime | null => {
  const canonical = EDIT_MIME_ALIASES[mime] ?? mime;
  return canonical === 'image/png' || canonical === 'image/jpeg' || canonical === 'image/webp'
    ? canonical
    : null;
};

const editFileExt = (mime: EditMime): string =>
  (mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png');

const outputFormatToMime = (format: string | undefined): string => {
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

const sniffImageMimeFromPrefix = (bytes: Uint8Array): string | null => {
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

const singleBinaryBlob = (lazy: LazyText): ExternalBlobRef | null => {
  if (lazy.chunks.length !== 1) return null;
  const only = lazy.chunks[0]!;
  return only.kind === 'blob' && only.blob.encoding === 'base64-binary' ? only.blob : null;
};

const readBlobPrefix = async (
  blob: ExternalBlobRef,
  maxBytes: number,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array> => {
  const targetBytes = Math.min(maxBytes, blob.rawByteLength);
  if (targetBytes <= 0) return new Uint8Array(0);
  const stream = await fileStore.getStream(blob.fileKey);
  if (stream === null) {
    throw new Error(`External lazy-text blob missing: ${blob.fileKey}`);
  }
  const reader = stream.getReader();
  const out = new Uint8Array(targetBytes);
  let filled = 0;
  let done = false;
  try {
    while (filled < targetBytes) {
      const step = await reader.read();
      if (step.done) {
        done = true;
        break;
      }
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      const take = Math.min(chunk.byteLength, targetBytes - filled);
      out.set(chunk.subarray(0, take), filled);
      filled += take;
    }
  } finally {
    if (!done) {
      try {
        await reader.cancel();
      } catch {
        // Stream already closed.
      }
    }
    reader.releaseLock();
  }
  return out.subarray(0, filled);
};

const readLazyImageHeaderPrefix = async (
  lazyBase64: LazyText,
  maxDecodedBytes: number,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array> => {
  const first = lazyBase64.chunks[0];
  if (
    first?.kind === 'blob'
    && first.blob.encoding === 'base64-binary'
    && (lazyBase64.chunks.length === 1 || first.blob.rawByteLength >= maxDecodedBytes)
  ) {
    return await readBlobPrefix(first.blob, maxDecodedBytes, fileStore);
  }
  const targetChars = Math.ceil(maxDecodedBytes / 3) * 4;
  let collected = '';
  for (const chunk of lazyBase64.chunks) {
    const remainingChars = targetChars - collected.length;
    if (remainingChars <= 0) break;
    if (chunk.kind === 'inline') {
      collected += chunk.text.slice(0, remainingChars);
      continue;
    }
    if (chunk.blob.encoding !== 'base64-binary') {
      throw new Error(`Unexpected non-binary lazy image blob: ${chunk.blob.fileKey}`);
    }
    const rawNeeded = Math.ceil(remainingChars / 4) * 3;
    const prefixBytes = await readBlobPrefix(chunk.blob, rawNeeded, fileStore);
    collected += encodeBase64(prefixBytes).slice(0, remainingChars);
  }
  const alignedLen = collected.length - (collected.length % 4);
  if (alignedLen === 0) return new Uint8Array(0);
  const decoded = decodeForgivingBase64(collected.slice(0, alignedLen));
  return decoded.subarray(0, Math.min(maxDecodedBytes, decoded.byteLength));
};

const readVerifiedBinaryBlobBytes = async (
  blob: ExternalBlobRef,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = await fileStore.get(blob.fileKey);
  if (bytes === null) {
    throw new Error(`External lazy-text blob missing: ${blob.fileKey}`);
  }
  if (bytes.byteLength !== blob.rawByteLength) {
    throw new Error(
      `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${bytes.byteLength}`,
    );
  }
  const owned = toOwnedBytes(bytes);
  const actualSha256 = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', owned)));
  if (actualSha256 !== blob.sha256) {
    throw new Error(`External lazy-text blob hash mismatch for ${blob.fileKey}`);
  }
  return owned;
};

const unspillLazyImageBytes = async (
  lazyBase64: LazyText,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => {
  const singleBlob = singleBinaryBlob(lazyBase64);
  if (singleBlob !== null) {
    return await readVerifiedBinaryBlobBytes(singleBlob, fileStore);
  }
  const base64 = await unspillLazyText(lazyBase64, fileStore);
  return toOwnedBytes(decodeForgivingBase64(base64));
};

export const hasGeminiInlineInputImages = (
  payload: GeminiGenerateContentPayload<TextValue>,
): boolean =>
  (payload.contents ?? []).some(content =>
    (content.parts ?? []).some(part => {
      if (part.thought === true || part.inlineData === undefined) return false;
      const essence = mediaTypeEssence(part.inlineData.mimeType);
      return essence !== null && isImageMediaType(essence);
    }));

const mapAspectRatioToSize = (
  aspectRatio: string,
): { readonly ok: true; readonly size?: string } | { readonly ok: false; readonly message: string } => {
  const trimmed = aspectRatio.trim();
  const upper = trimmed.toUpperCase();
  if (upper === 'ASPECT_RATIO_UNSPECIFIED') return { ok: true };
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
  if (width === height) return { ok: true, size: '1024x1024' };
  return { ok: true, size: width > height ? '1536x1024' : '1024x1536' };
};

const resolveOpenAIImageSize = (
  payload: GeminiGenerateContentPayload<TextValue>,
): { readonly ok: true; readonly size?: string } | { readonly ok: false; readonly message: string } => {
  const imageConfig = payload.generationConfig?.imageConfig;
  const responseFormatImage = payload.generationConfig?.responseFormat?.image;
  const imageSize = imageConfig?.imageSize ?? responseFormatImage?.imageSize;
  if (imageSize !== undefined && imageSize.trim() !== '') {
    const trimmedSize = imageSize.trim();
    if (OPENAI_IMAGE_SIZES.has(trimmedSize)) {
      return { ok: true, size: trimmedSize };
    }
    if (!GEMINI_SYMBOLIC_IMAGE_SIZES.has(trimmedSize.toUpperCase())) {
      return { ok: false, message: `Unsupported generationConfig.imageConfig.imageSize '${imageSize}'.` };
    }
  }
  const aspectRatio = imageConfig?.aspectRatio ?? responseFormatImage?.aspectRatio;
  if (aspectRatio !== undefined && aspectRatio.trim() !== '') {
    return mapAspectRatioToSize(aspectRatio);
  }
  return { ok: true };
};

const resolveOpenAIImageBackground = (
  raw: string | undefined,
): { readonly ok: true; readonly background?: 'transparent' | 'opaque' | 'auto' } | { readonly ok: false; readonly message: string } => {
  if (raw === undefined) return { ok: true };
  switch (raw.toUpperCase()) {
  case 'BACKGROUND_UNSPECIFIED':
  case 'AUTO':
    return { ok: true, background: 'auto' };
  case 'TRANSPARENT':
    return { ok: true, background: 'transparent' };
  case 'OPAQUE':
    return { ok: true, background: 'opaque' };
  default:
    return { ok: false, message: `Unsupported generationConfig.imageConfig.background '${raw}'.` };
  }
};

const resolveOpenAIOutputFormat = (
  payload: GeminiGenerateContentPayload<TextValue>,
): {
  readonly ok: true;
  readonly outputFormat?: 'png' | 'jpeg' | 'webp';
  readonly outputCompression?: number;
} | { readonly ok: false; readonly message: string } => {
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
      return { ok: false, message: 'generationConfig.imageConfig.imageOutputOptions.compressionQuality must be an integer between 0 and 100.' };
    }
    if (outputFormat === 'jpeg' || outputFormat === 'webp') {
      outputCompression = compression;
    }
  }

  return {
    ok: true,
    ...(outputFormat !== undefined ? { outputFormat } : {}),
    ...(outputCompression !== undefined ? { outputCompression } : {}),
  };
};

interface RawGeminiInputImage {
  readonly mimeType: string;
  readonly data: TextValue;
}

const prepareUploadedImage = async (
  raw: RawGeminiInputImage,
  index: number,
  imageProcessor: ImageProcessor,
  fileStore: LazyTextBlobStore,
): Promise<UploadedFile> => {
  if (isLazyText(raw.data)) {
    const byteLength = strictBinaryLazyBase64DecodedByteLength(raw.data);
    if (byteLength !== null) {
      const prefix = await readLazyImageHeaderPrefix(raw.data, IMAGE_HEADER_SNIFF_BYTES, fileStore);
      const effectiveMime = sniffImageMimeFromPrefix(prefix) ?? raw.mimeType;
      const supported = editSupportedMime(effectiveMime);
      if (supported !== null) {
        return {
          name: `image_${index}.${editFileExt(supported)}`,
          mediaType: supported,
          lazyBase64: raw.data,
          byteLength,
        };
      }
      const bytes = await unspillLazyImageBytes(raw.data, fileStore);
      const webp = toOwnedBytes(await imageProcessor.compressToWebp(bytes, null));
      return {
        name: `image_${index}.webp`,
        mediaType: 'image/webp',
        bytes: webp,
      };
    }
    const text = await unspillLazyText(raw.data, fileStore);
    return await prepareEagerUploadedImage(raw.mimeType, text, index, imageProcessor);
  }
  return await prepareEagerUploadedImage(raw.mimeType, raw.data, index, imageProcessor);
};

const prepareEagerUploadedImage = async (
  suppliedMime: string,
  base64: string,
  index: number,
  imageProcessor: ImageProcessor,
): Promise<UploadedFile> => {
  const bytes = toOwnedBytes(decodeForgivingBase64(base64));
  const effectiveMime = sniffImageMimeFromPrefix(bytes) ?? suppliedMime;
  const supported = editSupportedMime(effectiveMime);
  if (supported !== null) {
    return {
      name: `image_${index}.${editFileExt(supported)}`,
      mediaType: supported,
      bytes,
    };
  }
  const webp = toOwnedBytes(await imageProcessor.compressToWebp(bytes, null));
  return {
    name: `image_${index}.webp`,
    mediaType: 'image/webp',
    bytes: webp,
  };
};

export type BuiltGeminiImageRequest =
  | { readonly ok: true; readonly kind: 'generate'; readonly payload: OpenAIImagesGenerationsPayload }
  | { readonly ok: true; readonly kind: 'edit'; readonly payload: OpenAIImagesEditsRequest }
  | { readonly ok: false; readonly message: string };

export const buildGeminiImageGenerationRequest = async (
  payload: GeminiGenerateContentPayload<TextValue>,
  services: Pick<GatewayServices, 'fileStore' | 'imageProcessor'>,
): Promise<BuiltGeminiImageRequest> => {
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

  const textSegments: string[] = [];
  const inputImages: RawGeminiInputImage[] = [];

  if (payload.systemInstruction?.parts !== undefined) {
    for (const part of payload.systemInstruction.parts) {
      if (part.thought === true) continue;
      if (isTextValue(part.text)) {
        const text = isLazyText(part.text)
          ? await unspillLazyText(part.text, services.fileStore)
          : part.text;
        if (text.trim().length > 0) textSegments.push(text.trim());
      }
    }
  }

  for (const content of payload.contents ?? []) {
    for (const part of content.parts ?? []) {
      const kind = geminiGenerateContentPartKind(part);
      if (kind === null) continue;
      if (part.thought === true) continue;
      if (kind === 'text') {
        const rawText = part.text!;
        const text = isLazyText(rawText)
          ? await unspillLazyText(rawText, services.fileStore)
          : rawText;
        if (text.trim().length > 0) textSegments.push(text.trim());
        continue;
      }
      if (kind === 'inline_data') {
        const inlineData = part.inlineData!;
        const essence = mediaTypeEssence(inlineData.mimeType);
        if (essence === null || !isImageMediaType(essence)) {
          return { ok: false, message: `Unsupported non-image inlineData MIME type '${inlineData.mimeType}' for image generation.` };
        }
        inputImages.push({ mimeType: essence, data: inlineData.data });
        continue;
      }
      return { ok: false, message: `Image generation targets do not support '${kind}' parts.` };
    }
  }

  const prompt = textSegments.join('\n\n').trim();
  if (prompt.length === 0) {
    return { ok: false, message: 'Image generation requires a non-empty text prompt.' };
  }

  if (inputImages.length === 0) {
    const generationsPayload: OpenAIImagesGenerationsPayload = {
      prompt,
      n,
      ...(sizeResult.size !== undefined ? { size: sizeResult.size } : {}),
      ...(backgroundResult.background !== undefined ? { background: backgroundResult.background } : {}),
      ...(formatResult.outputFormat !== undefined ? { output_format: formatResult.outputFormat } : {}),
      ...(formatResult.outputCompression !== undefined ? { output_compression: formatResult.outputCompression } : {}),
    };
    return { ok: true, kind: 'generate', payload: generationsPayload };
  }

  let uploadedImages: UploadedFile[];
  try {
    uploadedImages = await Promise.all(
      inputImages.map((image, index) =>
        prepareUploadedImage(image, index, services.imageProcessor, services.fileStore)),
    );
  } catch (error) {
    return {
      ok: false,
      message: `Failed to decode input image: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const parameters: Record<string, string | number | boolean> = {
    prompt,
    n,
    ...(sizeResult.size !== undefined ? { size: sizeResult.size } : {}),
    ...(backgroundResult.background !== undefined ? { background: backgroundResult.background } : {}),
    ...(formatResult.outputFormat !== undefined ? { output_format: formatResult.outputFormat } : {}),
    ...(formatResult.outputCompression !== undefined ? { output_compression: formatResult.outputCompression } : {}),
  };
  return {
    ok: true,
    kind: 'edit',
    payload: {
      images: uploadedImages.map(file => ({ type: 'upload' as const, file })),
      parameters,
    },
  };
};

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

const geminiUsageFromOpenAIImagesUsage = (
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

const geminiEventFromImagesResult = (
  result: OpenAIImagesResultEx,
  modelVersion: string,
): GeminiGenerateContentStreamEvent => {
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
    return geminiGenerateContentRpcErrorPayload(502, 'Image upstream response did not contain inline image data.');
  }

  const usageMetadata = geminiUsageFromOpenAIImagesUsage(result.usage);
  return {
    responseId: `resp_img_${crypto.randomUUID().replace(/-/g, '')}`,
    modelVersion,
    candidates,
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  };
};

export const openAIImagesBodyToGeminiStream = <S>(
  scope: StageScope<S>,
  body: OpenAIImagesResultEx | Stream<OpenAIImagesStreamItem, OperationStreamError>,
  modelVersion: string,
): Stream<GeminiGenerateContentStreamEvent, OperationStreamError> => {
  if (!isStream(body)) {
    return createStream(scope, () => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
      yield ok(geminiEventFromImagesResult(body, modelVersion));
    })());
  }

  return createStream(scope, producer => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
    const reader = producer.open(body);
    let finalB64: string | undefined;
    let outputFormat: string | undefined;
    let usage: OpenAIImagesUsageEx | undefined;
    let streamErrorEvent: GeminiGenerateContentErrorResponse | undefined;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        const { event } = item.value;
        if (isOpenAIImagesCompletedEvent(event)) {
          if (typeof event.b64_json === 'string') finalB64 = event.b64_json;
          if (typeof event.output_format === 'string') outputFormat = event.output_format;
          if (isJsonObject(event.usage)) usage = event.usage as OpenAIImagesUsageEx;
        } else if (isOpenAIImagesErrorEvent(event)) {
          const errObj = isJsonObject(event.error) ? event.error : undefined;
          const message = typeof errObj?.message === 'string'
            ? errObj.message
            : 'Image generation upstream stream reported an error.';
          streamErrorEvent = geminiGenerateContentRpcErrorPayload(502, message);
        }
      }
    } finally {
      reader.discard();
    }

    if (producer.signal.aborted) return;
    if (streamErrorEvent !== undefined) {
      yield ok(streamErrorEvent);
      return;
    }
    if (finalB64 === undefined) {
      yield ok(geminiGenerateContentRpcErrorPayload(502, 'Image upstream stream ended without a completed image.'));
      return;
    }
    yield ok(geminiEventFromImagesResult({
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: finalB64 }],
      ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }, modelVersion));
  })(), { moveResources: [body] });
};

export const translateOpenAIImagesErrorToGemini = (
  error: OperationError<OpenAIErrorBodyEx>,
): Err<OperationError<GeminiGenerateContentErrorResponse>> => {
  if (error.kind === 'transport' || error.kind === 'aborted') {
    return err(error);
  }
  const { status, headers } = error.head;
  const cleanHeaders = deleteHeader(headers, 'content-type');
  if (error.kind === 'protocol') {
    const message = error.error.error.message || `Image generation upstream returned HTTP ${status}.`;
    return protocolError(status, geminiGenerateContentRpcErrorPayload(status, message), cleanHeaders);
  }
  const text = bufferedBodyText(error.body).trim();
  let message = text;
  if (error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error)) {
    const inner = error.body.value.error.message;
    if (typeof inner === 'string' && inner.length > 0) message = inner;
  }
  return protocolError(
    status,
    geminiGenerateContentRpcErrorPayload(status, message || `Image generation upstream returned HTTP ${status}.`),
    cleanHeaders,
  );
};

export const geminiImageInputError = (
  message: string,
): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(400, message);
