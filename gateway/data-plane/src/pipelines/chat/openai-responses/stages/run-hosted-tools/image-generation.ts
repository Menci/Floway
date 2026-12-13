import { isEqual } from 'es-toolkit';

import type {
  HostedToolHistoryExpansion,
  HostedToolLifecycleEvent,
  HostedToolOutputItem,
  HostedToolProducerContext,
  HostedToolRegistration,
  HostedToolSlotResult,
  HostedToolSlotReturn,
} from './index.ts';
import {
  isAbortedOperationStreamError,
  toOwnedBytes,
} from '../../../../common/index.ts';
import { getCompiledDataPlane } from '../../../../compiled.ts';
import { openaiResponsesStreamErrorMessage } from '../../lib/errors.ts';
import {
  createExternalImageFetcher,
  type ExternalImageFetcher,
  type ExternalImageFetchResult,
} from '../../lib/external-image-fetcher.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
import {
  getHeader,
  isStream,
  type HttpHeaders,
  type StreamReader,
} from '@floway-dev/pipeline';
import { sleep } from '@floway-dev/platform';
import { dimensionsFromBytes, type ImageProcessor } from '@floway-dev/platform';
import {
  canonicalBase64DecodedByteLength,
  concatTextValues,
  createLazyText,
  decodeForgivingBase64,
  encodeBase64,
  encodeHex,
  isImageMediaType,
  isJsonObject,
  isLazyText,
  isTextValue,
  isTextValueNonEmpty,
  matchInlineDataUrlPrefix,
  materializeLazyText,
  mediaTypeEssence,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobStore,
  type OpenAIErrorBodyEx,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  isOpenAIImagesPartialImageEvent,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamItem,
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
import type {
  OperationError,
  OperationStreamError,
} from '@floway-dev/upstream';

const SHIM_TOOL_NAME = 'image_generation';
const DEFAULT_IMAGE_MODEL = 'gpt-image-2';

const IMAGE_ITERATION_CAP = 10;
const RETRY_CAP_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_REMOTE_IMAGE_TOTAL_BYTES = 50 * 1024 * 1024;

const ALLOWED_SIZES = new Set(['1024x1024', '1024x1536', '1536x1024', 'auto']);
const ALLOWED_QUALITIES = new Set(['low', 'medium', 'high', 'auto']);
const ALLOWED_BACKGROUNDS = new Set(['transparent', 'opaque', 'auto']);
const ALLOWED_OUTPUT_FORMATS = new Set(['png', 'jpeg']);
const ALLOWED_MODERATIONS = new Set(['auto', 'low']);
const ALLOWED_ACTIONS = new Set(['generate', 'edit', 'auto']);
const ALLOWED_INPUT_FIDELITY = new Set(['high', 'low']);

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
  (mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png');

const outputFormatMime = (outputFormat: string | null | undefined): string =>
  (outputFormat === 'jpeg' ? 'image/jpeg' : outputFormat === 'webp' ? 'image/webp' : 'image/png');

const isHostedImageGenerationTool = (tool: OpenAIResponsesTool): tool is OpenAIResponsesImageGenerationTool =>
  tool.type === 'image_generation';

const recognizeImageGenerationTool = (raw: OpenAIResponsesTool): OpenAIResponsesImageGenerationTool | undefined =>
  (isHostedImageGenerationTool(raw) ? raw : undefined);

interface EagerImageSource {
  readonly kind: 'eager';
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: string;
}

interface LazyImageSource {
  readonly kind: 'lazy';
  readonly lazyBase64: LazyText;
  readonly byteLength: number;
  readonly mimeType: string;
}

type ImageSource = EagerImageSource | LazyImageSource;

type PreparedImageSource =
  | {
    readonly kind: 'eager';
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly mimeType: EditMime;
  }
  | {
    readonly kind: 'lazy';
    readonly lazyBase64: LazyText;
    readonly byteLength: number;
    readonly mimeType: EditMime;
  };

interface RemoteImageSource {
  readonly wireUrl: string;
  readonly invalidUrlParam: string;
  readonly afterMaterializationError?: PrepareConfigError;
}

type ImageSourceReference = ImageSource | RemoteImageSource;

const isRemoteImageSource = (source: ImageSourceReference): source is RemoteImageSource =>
  'wireUrl' in source;

const IMAGE_HEADER_SNIFF_BYTES = 12;
const CANONICAL_BASE64_INLINE_PATTERN = /^[A-Za-z0-9+/=]*$/;
// Valid final data chars preceding `=` (low 2 bits zero) and `==` (low 4 bits zero).
const VALID_SINGLE_PAD_PREV = /^[AEIMQUYcgkosw048]$/;
const VALID_DOUBLE_PAD_PREV = /^[AQgw]$/;

const parseDataUrlHeader = (
  header: string,
): { readonly suppliedMimeType: string; readonly isBase64: boolean } | null => {
  if (header.length < 6 || header.slice(0, 5).toLowerCase() !== 'data:' || !header.endsWith(',')) {
    return null;
  }
  const meta = header.slice(5, -1);
  const semi = meta.indexOf(';');
  if (semi === -1) {
    return { suppliedMimeType: meta, isBase64: false };
  }
  const suppliedMimeType = meta.slice(0, semi);
  const lastParam = meta.slice(meta.lastIndexOf(';') + 1).toLowerCase();
  return { suppliedMimeType, isBase64: lastParam === 'base64' };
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
        // Ignore cancel error on an already-closed stream.
      }
    }
    reader.releaseLock();
  }
  if (done && filled < targetBytes) {
    throw new Error(
      `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${filled}`,
    );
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
    if (chunk.blob.encoding === 'base64-binary') {
      const rawNeeded = Math.ceil(remainingChars / 4) * 3;
      const prefixBytes = await readBlobPrefix(chunk.blob, rawNeeded, fileStore);
      collected += encodeBase64(prefixBytes).slice(0, remainingChars);
      continue;
    }
    const utf8Prefix = await readBlobPrefix(chunk.blob, remainingChars, fileStore);
    collected += new TextDecoder('utf-8', { fatal: true }).decode(utf8Prefix);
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

const materializeLazyImageBytes = async (
  lazyBase64: LazyText,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (
    lazyBase64.chunks.length === 1
    && lazyBase64.chunks[0]!.kind === 'blob'
    && lazyBase64.chunks[0]!.blob.encoding === 'base64-binary'
  ) {
    return await readVerifiedBinaryBlobBytes(lazyBase64.chunks[0]!.blob, fileStore);
  }
  const base64 = await materializeLazyText(lazyBase64, fileStore);
  return toOwnedBytes(decodeForgivingBase64(base64));
};

const lazySourceKey = (lazy: LazyText): string =>
  lazy.chunks.map(chunk =>
    (chunk.kind === 'inline'
      ? `i:${chunk.text}`
      : `b:${chunk.blob.fileKey}\0${chunk.blob.encoding}\0${chunk.blob.rawByteLength}\0${chunk.blob.sha256}`)).join('\u0001');

const prepareEditSources = async (
  sources: readonly ImageSource[],
  imageProcessor: ImageProcessor,
  fileStore: LazyTextBlobStore,
): Promise<readonly PreparedImageSource[]> => {
  const sniffedByLazyKey = new Map<string, Promise<string | null>>();
  const keyBySource = new Map<ImageSource, Promise<{ readonly key: string; readonly bytes?: Uint8Array<ArrayBuffer> }>>();
  const preparedByContent = new Map<string, Promise<PreparedImageSource>>();

  const sniffLazy = (lazy: LazyText): Promise<string | null> => {
    const id = lazySourceKey(lazy);
    let pending = sniffedByLazyKey.get(id);
    if (pending === undefined) {
      pending = readLazyImageHeaderPrefix(lazy, IMAGE_HEADER_SNIFF_BYTES, fileStore)
        .then(prefix => sniffImageMimeFromPrefix(prefix));
      sniffedByLazyKey.set(id, pending);
    }
    return pending;
  };

  return await Promise.all(sources.map(async source => {
    const sniffedMime = source.kind === 'lazy'
      ? await sniffLazy(source.lazyBase64)
      : sniffImageMimeFromPrefix(source.bytes);
    const effectiveMime = sniffedMime ?? source.mimeType;
    const supportedMime = editSupportedMime(effectiveMime);
    if (supportedMime !== null) {
      return source.kind === 'lazy'
        ? {
            kind: 'lazy' as const,
            lazyBase64: source.lazyBase64,
            byteLength: source.byteLength,
            mimeType: supportedMime,
          }
        : {
            kind: 'eager' as const,
            bytes: source.bytes,
            mimeType: supportedMime,
          };
    }

    let keyPromise = keyBySource.get(source);
    if (keyPromise === undefined) {
      if (
        source.kind === 'lazy'
        && source.lazyBase64.chunks.length === 1
        && source.lazyBase64.chunks[0]!.kind === 'blob'
        && source.lazyBase64.chunks[0]!.blob.encoding === 'base64-binary'
      ) {
        const { sha256 } = source.lazyBase64.chunks[0]!.blob;
        keyPromise = Promise.resolve({ key: `${effectiveMime}\u0000${sha256}` });
      } else {
        keyPromise = (async () => {
          const bytes = source.kind === 'eager'
            ? source.bytes
            : await materializeLazyImageBytes(source.lazyBase64, fileStore);
          const digest = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
          return { key: `${effectiveMime}\u0000${digest}`, bytes };
        })();
      }
      keyBySource.set(source, keyPromise);
    }
    const resolved = await keyPromise;

    let prepared = preparedByContent.get(resolved.key);
    if (prepared === undefined) {
      // https://github.com/openai/openai-node/blob/ec2f57fd0d66e94782656b986d7b3eb03225369c/src/resources/images.ts#L560-L572
      prepared = (async () => {
        const bytes = resolved.bytes
          ?? (source.kind === 'eager'
            ? source.bytes
            : await materializeLazyImageBytes(source.lazyBase64, fileStore));
        const encoded = await imageProcessor.compressToWebp(bytes, null);
        return {
          kind: 'eager' as const,
          bytes: toOwnedBytes(encoded),
          mimeType: 'image/webp' as const,
        };
      })();
      preparedByContent.set(resolved.key, prepared);
    }
    return await prepared;
  }));
};

const tryLazyImageSource = (lazyBase64: LazyText, mimeType: string): LazyImageSource | null => {
  const { chunks } = lazyBase64;
  if (chunks.length === 1 && chunks[0]!.kind === 'blob' && chunks[0]!.blob.encoding === 'base64-binary') {
    const { blob } = chunks[0]!;
    if (blob.textByteLength !== Math.ceil(blob.rawByteLength / 3) * 4) return null;
    return {
      kind: 'lazy',
      lazyBase64,
      byteLength: blob.rawByteLength,
      mimeType,
    };
  }

  for (const chunk of chunks) {
    if (chunk.kind === 'blob') {
      if (chunk.blob.encoding !== 'base64-binary') return null;
    } else if (!CANONICAL_BASE64_INLINE_PATTERN.test(chunk.text)) {
      return null;
    }
  }

  const byteLength = canonicalBase64DecodedByteLength(lazyBase64);
  if (byteLength === null) return null;

  const last = chunks.at(-1);
  if (last?.kind === 'inline') {
    const firstEq = last.text.indexOf('=');
    if (firstEq !== -1) {
      const padLen = last.text.length - firstEq;
      if (padLen > 2 || last.text.slice(firstEq) !== '='.repeat(padLen)) return null;
      if (firstEq === 0) return null;
      const prevChar = last.text[firstEq - 1]!;
      const validPrev = padLen === 1
        ? VALID_SINGLE_PAD_PREV.test(prevChar)
        : VALID_DOUBLE_PAD_PREV.test(prevChar);
      if (!validPrev) return null;
    }
  }

  return {
    kind: 'lazy',
    lazyBase64,
    byteLength,
    mimeType,
  };
};

type LazyInputImageParse =
  | { readonly kind: 'lazy'; readonly source: LazyImageSource }
  | { readonly kind: 'error'; readonly failure: Exclude<InputImageDecodeResult, { readonly ok: true }> }
  | { readonly kind: 'materialize' };

const inspectLazyInputImageUrl = (imageUrl: LazyText): LazyInputImageParse => {
  const first = imageUrl.chunks[0];
  if (first === undefined) return { kind: 'error', failure: { ok: false, reason: 'invalid_format' } };
  if (first.kind === 'blob') {
    return first.blob.encoding === 'base64-binary'
      ? { kind: 'error', failure: { ok: false, reason: 'invalid_format' } }
      : { kind: 'materialize' };
  }

  if (/^https?:\/\//i.test(first.text)) return { kind: 'materialize' };
  const comma = first.text.indexOf(',');
  if (comma === -1) {
    const second = imageUrl.chunks[1];
    if (second?.kind === 'blob' && second.blob.encoding === 'utf8') {
      return { kind: 'materialize' };
    }
    return { kind: 'error', failure: { ok: false, reason: 'invalid_format' } };
  }

  const header = first.text.slice(0, comma + 1);
  const parsedHeader = parseDataUrlHeader(header);
  if (parsedHeader === null) {
    return { kind: 'error', failure: { ok: false, reason: 'invalid_format' } };
  }

  const { suppliedMimeType, isBase64 } = parsedHeader;
  const mimeType = mediaTypeEssence(suppliedMimeType);
  if (!isImageMediaType(mimeType) || mimeType === null) {
    return { kind: 'error', failure: { ok: false, reason: 'unsupported_mime', mimeType: suppliedMimeType } };
  }
  if (!isBase64) {
    return { kind: 'error', failure: { ok: false, reason: 'missing_base64_separator' } };
  }

  const tail = first.text.slice(comma + 1);
  const rest = createLazyText([
    ...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []),
    ...imageUrl.chunks.slice(1),
  ]);
  if (!isLazyText(rest)) return { kind: 'materialize' };
  const lazySource = tryLazyImageSource(rest, mimeType);
  return lazySource === null ? { kind: 'materialize' } : { kind: 'lazy', source: lazySource };
};

type LazyInlineImageParse =
  | { readonly kind: 'lazy'; readonly source: LazyImageSource }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'materialize' };

const inspectLazyInlineImage = (value: LazyText, fallbackMime: string): LazyInlineImageParse => {
  const first = value.chunks[0];
  if (first === undefined) return { kind: 'invalid' };
  if (first.kind === 'inline') {
    if (/^https?:\/\//i.test(first.text)) return { kind: 'materialize' };
    if (/^data:/i.test(first.text)) {
      const comma = first.text.indexOf(',');
      if (comma === -1) {
        const second = value.chunks[1];
        return second?.kind === 'blob' && second.blob.encoding === 'utf8'
          ? { kind: 'materialize' }
          : { kind: 'invalid' };
      }
      const header = first.text.slice(0, comma + 1);
      const parsedHeader = parseDataUrlHeader(header);
      if (!parsedHeader?.isBase64) return { kind: 'invalid' };
      const mimeType = mediaTypeEssence(parsedHeader.suppliedMimeType) ?? fallbackMime;
      const tail = first.text.slice(comma + 1);
      const rest = createLazyText([
        ...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []),
        ...value.chunks.slice(1),
      ]);
      if (!isLazyText(rest)) return { kind: 'materialize' };
      const lazySource = tryLazyImageSource(rest, mimeType);
      return lazySource === null ? { kind: 'materialize' } : { kind: 'lazy', source: lazySource };
    }
  }
  const lazySource = tryLazyImageSource(value, fallbackMime);
  return lazySource === null ? { kind: 'materialize' } : { kind: 'lazy', source: lazySource };
};

const decodeInlineImage = (
  imageUrl: string,
  fallbackMime = 'image/png',
  cache?: Map<string, ImageSource | null>,
): ImageSource | null => {
  const comma = imageUrl.slice(0, 5).toLowerCase() === 'data:' ? imageUrl.indexOf(',') : -1;
  const parsedHeader = comma === -1 ? null : parseDataUrlHeader(imageUrl.slice(0, comma + 1));
  let payload: string;
  let mimeType: string;
  if (parsedHeader === null) {
    if (/^https?:\/\//i.test(imageUrl)) return null;
    payload = imageUrl;
    mimeType = fallbackMime;
  } else {
    if (!parsedHeader.isBase64) return null;
    payload = imageUrl.slice(comma + 1);
    mimeType = mediaTypeEssence(parsedHeader.suppliedMimeType) ?? fallbackMime;
  }

  const cacheKey = `${mimeType}\u0000${payload}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey) ?? null;

  let decoded: ImageSource | null;
  try {
    decoded = { kind: 'eager', bytes: toOwnedBytes(decodeForgivingBase64(payload)), mimeType };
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
  if (imageUrl.slice(0, 5).toLowerCase() !== 'data:') return { ok: false, reason: 'invalid_format' };
  const comma = imageUrl.indexOf(',');
  const parsedHeader = comma === -1 ? null : parseDataUrlHeader(imageUrl.slice(0, comma + 1));
  if (parsedHeader === null) return { ok: false, reason: 'invalid_format' };

  const { suppliedMimeType, isBase64 } = parsedHeader;
  const mimeType = mediaTypeEssence(suppliedMimeType);
  if (!isImageMediaType(mimeType) || mimeType === null) {
    return { ok: false, reason: 'unsupported_mime', mimeType: suppliedMimeType };
  }
  if (!isBase64) return { ok: false, reason: 'missing_base64_separator' };

  const payload = imageUrl.slice(comma + 1);
  const cacheKey = `${mimeType}\u0000${payload}`;
  if (decodedSources.has(cacheKey)) {
    const source = decodedSources.get(cacheKey);
    return source === null || source === undefined
      ? { ok: false, reason: 'invalid_base64' }
      : { ok: true, source };
  }

  try {
    const source: ImageSource = { kind: 'eager', bytes: toOwnedBytes(decodeForgivingBase64(payload)), mimeType };
    decodedSources.set(cacheKey, source);
    return { ok: true, source };
  } catch {
    decodedSources.set(cacheKey, null);
    return { ok: false, reason: 'invalid_base64' };
  }
};

interface ImageGenerationConfig {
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

type MaterializedImageGenerationConfig = Omit<ImageGenerationConfig, 'mask'> & {
  readonly mask?: ImageSource;
};

const prepareEditRequest = async (
  sources: readonly ImageSource[],
  config: MaterializedImageGenerationConfig,
  imageProcessor: ImageProcessor,
  fileStore: LazyTextBlobStore,
): Promise<{ readonly sources: readonly PreparedImageSource[]; readonly mask?: PreparedImageSource }> => {
  const originals = [...sources];
  if (config.mask !== undefined && !originals.includes(config.mask)) originals.push(config.mask);
  const prepared = await prepareEditSources(originals, imageProcessor, fileStore);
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

const integerInRange = (value: unknown, param: string, min: number, max: number): PrepareConfigError | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { message: `Invalid value: ${JSON.stringify(value)}. Expected an integer in [${min}, ${max}].`, param, code: 'invalid_value' };
  }
  if (value < min) return { message: `Invalid value: ${value}. Expected an integer >= ${min}.`, param, code: 'integer_below_min_value' };
  if (value > max) return { message: `Invalid value: ${value}. Expected an integer <= ${max}.`, param, code: 'integer_above_max_value' };
  return null;
};

// https://developers.openai.com/api/docs/guides/tools-image-generation
const resolveLazyOrString = (
  value: unknown,
  materializedBlobs: ReadonlyMap<string, string>,
): string | null => {
  if (typeof value === 'string') return value;
  if (!isLazyText(value)) return null;
  const parts: string[] = [];
  for (const chunk of value.chunks) {
    if (chunk.kind === 'inline') {
      parts.push(chunk.text);
    } else {
      const resolved = materializedBlobs.get(chunk.blob.fileKey);
      if (resolved === undefined) {
        throw new Error(`Unmaterialized LazyText blob in image_generation edit source: ${chunk.blob.fileKey}`);
      }
      parts.push(resolved);
    }
  }
  return parts.join('');
};

const resolveNonEmptyText = (
  value: unknown,
  materializedBlobs: ReadonlyMap<string, string>,
): string | null => {
  const resolved = resolveLazyOrString(value, materializedBlobs);
  return resolved !== null && resolved.length > 0 ? resolved : null;
};

const materializeImageGenerationBlobs = async (
  tools: readonly OpenAIResponsesTool[],
  input: readonly CanonicalOpenAIResponsesInputItem[],
  includeEditSources: boolean,
  fileStore: LazyTextBlobStore,
): Promise<ReadonlyMap<string, string>> => {
  const lazyValues: LazyText[] = [];
  if (includeEditSources) {
    for (const tool of tools) {
      if (!isHostedImageGenerationTool(tool)) continue;
      const maskField = tool.input_image_mask;
      if (typeof maskField === 'object' && maskField !== null && !Array.isArray(maskField)) {
        const maskUrl = (maskField as { image_url?: unknown }).image_url;
        if (isLazyText(maskUrl) && inspectLazyInlineImage(maskUrl, 'image/png').kind === 'materialize') {
          lazyValues.push(maskUrl);
        }
      }
    }
  }
  for (const [inputIndex, item] of input.entries()) {
    if (includeEditSources) {
      for (const { image } of inputImagesOf(item, inputIndex)) {
        if (isLazyText(image.image_url) && inspectLazyInputImageUrl(image.image_url).kind === 'materialize') {
          lazyValues.push(image.image_url);
        }
      }
    }
    if (item.type === 'image_generation_call') {
      if (
        includeEditSources
        && isLazyText(item.result)
        && inspectLazyInlineImage(item.result, outputFormatMime(item.output_format)).kind === 'materialize'
      ) {
        lazyValues.push(item.result);
      }
      if (isLazyText(item.revised_prompt)) lazyValues.push(item.revised_prompt);
    }
  }
  if (lazyValues.length === 0) return new Map();

  const seenKeys = new Set<string>();
  const blobCache = new Map<string, Promise<string>>();
  const materialized = new Map<string, string>();
  const tasks: Promise<void>[] = [];
  for (const lazy of lazyValues) {
    for (const chunk of lazy.chunks) {
      if (chunk.kind !== 'blob' || seenKeys.has(chunk.blob.fileKey)) continue;
      seenKeys.add(chunk.blob.fileKey);
      const singleChunk = createLazyText([chunk]) as LazyText;
      tasks.push(materializeLazyText(singleChunk, fileStore, blobCache).then(text => {
        materialized.set(chunk.blob.fileKey, text);
      }));
    }
  }
  await Promise.all(tasks);
  return materialized;
};

const validateHostedImageGenerationEntry = (
  tool: OpenAIResponsesImageGenerationTool,
  toolPath: string,
  materializedBlobs: ReadonlyMap<string, string>,
): PrepareConfigResult => {
  const path = (field: string): string => `${toolPath}.${field}`;

  for (const key of Object.keys(tool)) {
    if (!KNOWN_TOOL_FIELDS.has(key) && (tool as Record<string, unknown>)[key] !== undefined) {
      return {
        ok: false,
        error: { message: `Unknown parameter: '${path(key)}'.`, param: path(key), code: 'unknown_parameter' },
      };
    }
  }

  const modelRaw = tool.model;
  if (modelRaw !== undefined && modelRaw !== null && (typeof modelRaw !== 'string' || modelRaw.length === 0)) {
    return {
      ok: false,
      error: { message: `Invalid value: ${JSON.stringify(modelRaw)}. Expected a non-empty model id.`, param: path('model'), code: 'invalid_value' },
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
  const compressionError = integerInRange(tool.output_compression, path('output_compression'), 0, 100);
  if (compressionError !== null) return { ok: false, error: compressionError };
  const partialError = integerInRange(tool.partial_images, path('partial_images'), 0, 3);
  if (partialError !== null) return { ok: false, error: partialError };

  // https://github.com/openai/openai-openapi/blob/5162af98d3147432c14680df789e8e12d4891e6b/openapi.yaml#L51524-L51539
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
    const rawMaskUrl = maskInput.image_url;
    if (!isTextValue(rawMaskUrl) || !isTextValueNonEmpty(rawMaskUrl)) {
      if (fileIdError !== null) return { ok: false, error: fileIdError };
      return { ok: false, error: invalidValue(path('input_image_mask'), maskField, ['{ image_url }']) };
    }
    let resolvedMaskString: string | null = null;
    if (isLazyText(rawMaskUrl)) {
      const lazyMask = inspectLazyInlineImage(rawMaskUrl, 'image/png');
      if (lazyMask.kind === 'lazy') {
        if (fileIdError !== null) return { ok: false, error: fileIdError };
        mask = lazyMask.source;
      } else if (lazyMask.kind === 'invalid') {
        return {
          ok: false,
          error: {
            message: 'image_generation input_image_mask.image_url must contain valid base64 image data.',
            param: path('input_image_mask.image_url'),
            code: 'invalid_value',
          },
        };
      } else {
        resolvedMaskString = resolveNonEmptyText(rawMaskUrl, materializedBlobs);
      }
    } else {
      resolvedMaskString = rawMaskUrl;
    }

    if (mask === undefined) {
      if (resolvedMaskString === null) {
        if (fileIdError !== null) return { ok: false, error: fileIdError };
        return { ok: false, error: invalidValue(path('input_image_mask'), maskField, ['{ image_url }']) };
      }
      if (/^https?:\/\//i.test(resolvedMaskString)) {
        mask = {
          wireUrl: resolvedMaskString,
          invalidUrlParam: path('input_image_mask.image_url'),
          ...(fileIdError === null ? {} : { afterMaterializationError: fileIdError }),
        };
      } else {
        const decodedMask = decodeInlineImage(resolvedMaskString);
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
        if (fileIdError !== null) return { ok: false, error: fileIdError };
        mask = decodedMask;
      }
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
      ...(typeof tool.output_compression === 'number' ? { output_compression: tool.output_compression } : {}),
      ...(typeof tool.partial_images === 'number' ? { partial_images: tool.partial_images } : {}),
      ...(typeof inputFidelity === 'string' ? { input_fidelity: inputFidelity as 'high' | 'low' } : {}),
      ...(mask !== undefined ? { mask } : {}),
      action: (typeof action === 'string' ? action : 'auto') as ImageGenerationConfig['action'],
    },
  };
};

const prepareImageGenerationConfig = (
  tools: readonly OpenAIResponsesTool[],
  paths: readonly string[] = tools.map((_, index) => `tools[${index}]`),
  materializedBlobs: ReadonlyMap<string, string> = new Map(),
): PrepareConfigResult => {
  let config: ImageGenerationConfig | undefined;
  for (const [i, tool] of tools.entries()) {
    if (!isHostedImageGenerationTool(tool)) continue;
    const validated = validateHostedImageGenerationEntry(tool, paths[i]!, materializedBlobs);
    if (!validated.ok) return validated;
    config = validated.config;
  }
  if (config === undefined) {
    return { ok: false, error: { message: 'No image_generation tool present.', param: 'tools', code: 'unknown_parameter' } };
  }
  return { ok: true, config };
};

const buildImageGenerationFunctionTool = (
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

const synthesizeImageGenerationCallId = (): string =>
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
  return content.flatMap((block, contentIndex) => (block.type === 'input_image'
    ? [{ image: block, path: `input[${inputIndex}].${field}[${contentIndex}]` }]
    : []));
};

interface ImageOperationError {
  readonly message: string;
  readonly errorType: string;
  readonly param: string | null;
  readonly code: string | null;
}

type RemoteImageFailure =
  | Exclude<ExternalImageFetchResult, { readonly type: 'success' }>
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
  return sniffImageMimeFromPrefix(bytes);
};

const createRemoteImageMaterializer = (
  fetchExternalImage: ExternalImageFetcher,
  requestSignal: AbortSignal,
) => {
  const materialized = new Map<string, ImageSource>();
  const materializedByData = new Map<Uint8Array, ImageSource>();
  let materializedBytes = 0;

  const materialize = async (
    source: RemoteImageSource,
  ): Promise<{ readonly ok: true; readonly source: ImageSource } | { readonly ok: false; readonly failure: RemoteImageFailure }> => {
    const fetched = await fetchExternalImage(source.wireUrl, requestSignal);
    if (fetched.type !== 'success') return { ok: false, failure: fetched };

    const cached = materializedByData.get(fetched.data);
    if (cached !== undefined) return { ok: true, source: cached };

    const mimeType = supportedImageMimeFromBytes(fetched.data);
    if (mimeType === null) return { ok: false, failure: { type: 'invalid-image' } };
    if (materializedBytes + fetched.data.byteLength > MAX_REMOTE_IMAGE_TOTAL_BYTES) {
      return { ok: false, failure: { type: 'aggregate-too-large' } };
    }

    materializedBytes += fetched.data.byteLength;
    const result: ImageSource = { kind: 'eager', bytes: toOwnedBytes(fetched.data), mimeType };
    materializedByData.set(fetched.data, result);
    return { ok: true, source: result };
  };

  return {
    async inputs(sources: readonly RemoteImageSource[]): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: ImageOperationError }> {
      for (const source of sources) {
        const result = await materialize(source);
        if (!result.ok) return { ok: false, error: remoteInputError(source, result.failure) };
        materialized.set(source.wireUrl, result.source);
      }
      return { ok: true };
    },
    async mask(source: RemoteImageSource): Promise<{ readonly ok: true; readonly source: ImageSource } | { readonly ok: false; readonly error: ImageOperationError }> {
      const result = await materialize(source);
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
  failure: Exclude<InputImageDecodeResult, { readonly ok: true }>,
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
  materializedBlobs: ReadonlyMap<string, string>,
): ImageSourceInspection => {
  const sources: ImageSourceReference[] = [];
  let issue: ImageSourceIssue | undefined;
  for (const [inputIndex, item] of input.entries()) {
    for (const { image, path } of inputImagesOf(item, inputIndex)) {
      const rawImageUrl = image.image_url;
      const hasImageUrl = isTextValue(rawImageUrl) && isTextValueNonEmpty(rawImageUrl);
      const fileId = typeof image.file_id === 'string' && image.file_id.length > 0 ? image.file_id : null;
      if (hasImageUrl && fileId !== null) {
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
      if (hasImageUrl) {
        if (isLazyText(rawImageUrl)) {
          const lazyParsed = inspectLazyInputImageUrl(rawImageUrl);
          if (lazyParsed.kind === 'lazy') {
            sources.push(lazyParsed.source);
            continue;
          }
          if (lazyParsed.kind === 'error') {
            return {
              sources,
              issue: { kind: 'native', error: inputImageDecodeError(`${path}.image_url`, lazyParsed.failure) },
            };
          }
        }
        const imageUrl = resolveNonEmptyText(rawImageUrl, materializedBlobs);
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
    if (item.type === 'image_generation_call') {
      const rawResult = item.result;
      if (isTextValue(rawResult) && isTextValueNonEmpty(rawResult)) {
        const fallbackMime = outputFormatMime(item.output_format);
        if (isLazyText(rawResult)) {
          const lazyParsed = inspectLazyInlineImage(rawResult, fallbackMime);
          if (lazyParsed.kind === 'lazy') {
            sources.push(lazyParsed.source);
            continue;
          }
          if (lazyParsed.kind === 'invalid') {
            return {
              sources,
              issue: {
                kind: 'invariant',
                message: `Stored image_generation_call at input[${inputIndex}] contains invalid result bytes.`,
              },
            };
          }
        }
        const resultText = resolveNonEmptyText(rawResult, materializedBlobs);
        if (resultText !== null) {
          const decoded = decodeInlineImage(resultText, fallbackMime, decodedSources);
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
    }
  }
  return { sources, ...(issue === undefined ? {} : { issue }) };
};

const createImageSourceInspector = (
  materializedBlobs: ReadonlyMap<string, string>,
): ((input: readonly CanonicalOpenAIResponsesInputItem[]) => ImageSourceInspection) => {
  const decodedSources = new Map<string, ImageSource | null>();
  return input => inspectImageSourcesWithCache(input, decodedSources, materializedBlobs);
};

const resolveImageOperation = (
  config: ImageGenerationConfig,
  inspection: ImageSourceInspection,
):
  | { readonly ok: true; readonly action: 'generate' | 'edit'; readonly sources: readonly ImageSourceReference[] }
  | { readonly ok: false; readonly error: ImageOperationError } => {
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
  readonly code: string | null;
  readonly message: string;
  readonly retryable: boolean;
}

interface EchoFields {
  output_format?: 'png' | 'jpeg';
  quality?: 'low' | 'medium' | 'high';
  background?: 'transparent' | 'opaque';
  size?: string;
}

type ImageOutcome =
  | { readonly ok: true; readonly b64: string; readonly echo: EchoFields }
  | { readonly ok: false; readonly error: ImageError };

type ImageStreamOutcome =
  | ImageOutcome
  | { readonly ok: false; readonly aborted: true; readonly reason?: unknown };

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

const isRetryableImageError = (code: string | null, type?: string): boolean =>
  (code !== null && RETRYABLE_IMAGE_ERROR_CODES.has(code))
  || (type !== undefined && RETRYABLE_IMAGE_ERROR_CODES.has(type));

const imageOutcomeFromOperationError = (
  error: Extract<OperationError<OpenAIErrorBodyEx>, { readonly kind: 'protocol' | 'raw' }>,
): ImageOutcome => {
  const { status } = error.head;
  let parsedType: string | undefined;
  let parsedCode: string | null | undefined;
  let parsedMessage: string | undefined;
  const errObj = error.kind === 'protocol'
    ? error.error.error
    : error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error)
      ? error.body.value.error
      : undefined;
  if (errObj !== undefined) {
    if (typeof errObj.type === 'string') parsedType = errObj.type;
    if (typeof errObj.code === 'string' || errObj.code === null) parsedCode = errObj.code;
    if (typeof errObj.message === 'string') parsedMessage = errObj.message;
  }
  const code: string | null = parsedCode ?? (status >= 500 ? 'server_error' : null);
  const type = parsedType ?? 'image_generation_error';
  const message = parsedMessage ?? `Image backend returned HTTP ${status}`;
  return {
    ok: false,
    error: { type, code, message, retryable: isRetryableImageError(code, type) },
  };
};

const extractImageOutcomeFromResult = (parsed: OpenAIImagesResultEx): ImageOutcome => {
  const first = Array.isArray(parsed.data) && parsed.data.length > 0
    ? parsed.data[0]
    : undefined;
  const b64 = typeof first?.b64_json === 'string' ? first.b64_json : null;
  if (b64 === null) {
    return {
      ok: false,
      error: {
        type: 'image_generation_error',
        message: 'Image backend response did not contain image bytes.',
        code: 'server_error',
        retryable: true,
      },
    };
  }
  return { ok: true, b64, echo: extractEcho(parsed) };
};

// https://github.com/openai/openai-python/blob/d76d8c11c1da9f97aa8a0aaee8ccd44d2bc8f5e7/src/openai/_base_client.py#L789
const parseRetryAfterMs = (headers: HttpHeaders): number | null => {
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

const preparedToUploadedFile = (source: PreparedImageSource, name: string): UploadedFile =>
  (source.kind === 'lazy'
    ? {
        name,
        mediaType: source.mimeType,
        lazyBase64: source.lazyBase64,
        byteLength: source.byteLength,
      }
    : {
        name,
        mediaType: source.mimeType,
        bytes: source.bytes,
      });

const buildEditsRequest = (
  prompt: string,
  config: ImageGenerationConfig,
  sources: readonly PreparedImageSource[],
  mask: PreparedImageSource | undefined,
  stream: boolean,
): OpenAIImagesEditsRequest => {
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
    file: preparedToUploadedFile(source, `image_${index}.${editFileExt(source.mimeType)}`),
  }));
  const maskSource = mask === undefined
    ? undefined
    : {
        type: 'upload' as const,
        file: preparedToUploadedFile(mask, `mask.${editFileExt(mask.mimeType)}`),
      };
  return {
    images,
    ...(maskSource === undefined ? {} : { mask: maskSource }),
    parameters,
  };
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

const imageTerminal = (
  prompt: string,
  action: 'generate' | 'edit',
  outcome: ImageOutcome,
): HostedToolSlotResult => {
  if (!outcome.ok) {
    const item: HostedToolOutputItem & Omit<OpenAIResponsesOutputImageGenerationCall, 'id'> = {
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

  const item: HostedToolOutputItem & Omit<OpenAIResponsesOutputImageGenerationCall, 'id'> = {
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

const imageErrorFromStreamEvent = (event: Record<string, unknown>): ImageError => {
  const errObj = event.error as { message?: unknown; code?: unknown; type?: unknown } | undefined;
  const code = typeof errObj?.code === 'string' ? errObj.code : 'server_error';
  const type = typeof errObj?.type === 'string' ? errObj.type : 'image_generation_error';
  const message = typeof errObj?.message === 'string' ? errObj.message : 'Image backend stream reported an error.';
  return { type, code, message, retryable: isRetryableImageError(code, type) };
};

const consumeImageStream = async function* (
  reader: StreamReader<OpenAIImagesStreamItem, OperationStreamError>,
  signal: AbortSignal,
): AsyncGenerator<HostedToolLifecycleEvent, ImageStreamOutcome> {
  let finalB64: string | undefined;
  let finalEcho: EchoFields = {};
  let terminalError: ImageError | null = null;

  try {
    for await (const item of reader) {
      if (!item.ok) {
        if (isAbortedOperationStreamError(item.error) || signal.aborted) {
          const reason = item.error.kind === 'aborted'
            ? item.error.reason
            : item.error.kind === 'transport' && item.error.error.kind === 'aborted'
              ? item.error.error.reason
              : signal.aborted ? signal.reason : undefined;
          return { ok: false, aborted: true, ...(reason === undefined ? {} : { reason }) };
        }
        return {
          ok: false,
          error: {
            type: 'image_generation_error',
            message: openaiResponsesStreamErrorMessage(item.error),
            code: 'server_error',
            retryable: true,
          },
        };
      }
      if (terminalError !== null) continue;
      const { event } = item.value;
      if (isOpenAIImagesPartialImageEvent(event)) {
        yield {
          type: 'response.image_generation_call.partial_image',
          partial_image_index: typeof event.partial_image_index === 'number' ? event.partial_image_index : 0,
          partial_image_b64: typeof event.b64_json === 'string' ? event.b64_json : '',
          ...extractEcho(event),
        };
      } else if (isOpenAIImagesCompletedEvent(event)) {
        finalB64 = typeof event.b64_json === 'string' ? event.b64_json : undefined;
        finalEcho = extractEcho(event);
      } else if (isOpenAIImagesErrorEvent(event)) {
        terminalError = imageErrorFromStreamEvent(event);
      }
    }
  } finally {
    reader.discard();
  }

  if (signal.aborted) {
    return {
      ok: false,
      aborted: true,
      ...(signal.aborted && signal.reason !== undefined ? { reason: signal.reason } : {}),
    };
  }
  if (terminalError !== null) {
    return { ok: false, error: terminalError };
  }
  if (finalB64 === undefined) {
    return {
      ok: false,
      error: {
        type: 'image_generation_error',
        message: 'Image backend stream ended without a completed image.',
        code: 'server_error',
        retryable: true,
      },
    };
  }
  return { ok: true, b64: finalB64, echo: finalEcho };
};

const abortedSlotReturn = (signal: AbortSignal): HostedToolSlotReturn => ({
  aborted: true,
  ...(signal.reason === undefined ? {} : { reason: signal.reason }),
});

const imageServerErrorTerminal = (
  prompt: string,
  action: 'generate' | 'edit',
  error: unknown,
): HostedToolSlotResult => imageTerminal(prompt, action, {
  ok: false,
  error: {
    type: 'server_error',
    code: 'server_error',
    message: error instanceof Error ? error.message : String(error),
    retryable: true,
  },
});

const runImageSubRequestWithRetries = async function* (args: {
  readonly prompt: string;
  readonly action: 'generate' | 'edit';
  readonly isEdit: boolean;
  readonly sources: readonly ImageSource[];
  readonly config: MaterializedImageGenerationConfig;
  readonly producerCtx: HostedToolProducerContext;
}): AsyncGenerator<HostedToolLifecycleEvent, HostedToolSlotReturn> {
  const { prompt, action, isEdit, sources, config, producerCtx } = args;
  const { signal } = producerCtx.producer;
  const wantsPartials = (config.partial_images ?? 0) > 0;
  let editRequest: OpenAIImagesEditsRequest | undefined;
  let generationsPayload: OpenAIImagesGenerationsPayload | undefined;

  try {
    if (signal.aborted) return abortedSlotReturn(signal);

    if (isEdit) {
      const prepared = await prepareEditRequest(
        sources,
        config,
        producerCtx.producer.services.imageProcessor,
        producerCtx.producer.services.fileStore,
      );
      editRequest = buildEditsRequest(prompt, config, prepared.sources, prepared.mask, wantsPartials);
    } else {
      generationsPayload = buildGenerationsPayload(prompt, config, wantsPartials);
    }

    for (let retry = 0; ; retry += 1) {
      if (signal.aborted) return abortedSlotReturn(signal);

      const sub = isEdit
        ? await producerCtx.openSubRequest(getCompiledDataPlane().subRequests.openaiImagesEdits, {
            'inbound.http.headers': [],
            modelId: config.model,
            payload: editRequest!,
          })
        : await producerCtx.openSubRequest(getCompiledDataPlane().subRequests.openaiImagesGenerations, {
            'inbound.http.headers': [],
            modelId: config.model,
            payload: generationsPayload!,
          });

      let retryDelayMs: number | null = null;
      try {
        const { response: res } = sub;
        if (res.response.ok) {
          const { body } = res.response.value;
          if (isStream(body)) {
            const outcome = yield* consumeImageStream(
              producerCtx.producer.open(body),
              signal,
            );
            if ('aborted' in outcome) {
              return { aborted: true, ...(outcome.reason === undefined ? {} : { reason: outcome.reason }) };
            }
            return imageTerminal(prompt, action, outcome);
          }
          if (signal.aborted) return abortedSlotReturn(signal);
          return imageTerminal(prompt, action, extractImageOutcomeFromResult(body));
        }

        const error = res.response.error;
        if (error.kind === 'aborted') {
          return { aborted: true, ...(error.reason === undefined ? {} : { reason: error.reason }) };
        }
        if (signal.aborted) return abortedSlotReturn(signal);
        if (error.kind === 'transport') {
          return imageServerErrorTerminal(prompt, action, error.error);
        }
        const { status, headers } = error.head;
        if (status !== 429 || retry >= MAX_RATE_LIMIT_RETRIES) {
          return imageTerminal(prompt, action, imageOutcomeFromOperationError(error));
        }

        const base = 1000 * 2 ** retry;
        const backoffMs = base + Math.random() * base * 0.25;
        retryDelayMs = Math.min(parseRetryAfterMs(headers) ?? backoffMs, RETRY_CAP_MS);
      } finally {
        sub.release();
      }

      await sleep(retryDelayMs, signal);
    }
  } catch (error) {
    if (signal.aborted) return abortedSlotReturn(signal);
    return imageServerErrorTerminal(prompt, action, error);
  }
};

const expandImageGenerationCall = (
  item: OpenAIResponsesInputImageGenerationCall,
  materializedBlobs: ReadonlyMap<string, string>,
  replay?: { readonly data: unknown },
): HostedToolHistoryExpansion => {
  if (replay !== undefined && !isJsonObject(replay.data)) {
    throw new TypeError('Invalid image generation replay data');
  }
  const id = item.id !== undefined && item.id.length > 0 ? item.id : synthesizeImageGenerationCallId();
  const revisedPrompt = resolveLazyOrString(item.revised_prompt, materializedBlobs) ?? undefined;
  const output = item.status === 'failed'
    ? JSON.stringify({
        ok: false,
        error: {
          type: item.error?.type ?? 'image_generation_error',
          code: item.error?.code !== undefined ? item.error.code : 'server_error',
          message: item.error?.message ?? 'Image generation failed.',
          retryable: isRetryableImageError(item.error?.code ?? null, item.error?.type),
        },
      })
    : JSON.stringify({ ok: true, status: 'completed', id });
  const feedback: HostedToolHistoryExpansion['feedback'] = [];

  if (item.status !== 'failed' && isTextValue(item.result) && isTextValueNonEmpty(item.result)) {
    const mime = outputFormatMime(item.output_format);
    const imageUrl = matchInlineDataUrlPrefix(item.result) !== null
      ? item.result
      : concatTextValues(`data:${mime};base64,`, item.result);
    feedback.push({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'Generated image:' },
        { type: 'input_image', image_url: imageUrl as unknown as string, detail: 'auto' },
      ],
    });
  }
  const replayInputs = imageReplayInputs(revisedPrompt === undefined ? item : { ...item, revised_prompt: revisedPrompt });
  if (replay !== undefined && isEqual(replay.data, replayInputs)) {
    return { callSource: 'replay', output, feedback };
  }
  return {
    callSource: 'synthesized',
    synthesizedCall: { callId: `cc_from_${id}`, arguments: JSON.stringify({ prompt: revisedPrompt ?? '' }) },
    output,
    feedback,
  };
};

export const imageGenerationHostedTool: HostedToolRegistration = async ({ payload, model, scope }) => {
  const targetApi = openaiResponsesTargetPicker.pick(model.endpoints);
  if (targetApi === 'openaiResponses' && model.options.openaiResponsesImageGeneration !== 'shim') {
    return { type: 'inactive' };
  }

  const declarations = collectOpenAIResponsesToolEntries(payload);
  const tools = declarations.map(entry => entry.tool);
  const hasHostedTool = tools.some(isHostedImageGenerationTool);
  const hasReplayInput = payload.input.some(item => item.type === 'image_generation_call');
  if (!hasHostedTool && !hasReplayInput) return { type: 'inactive' };

  const materializedBlobs = await materializeImageGenerationBlobs(
    tools,
    payload.input,
    hasHostedTool,
    scope.services.fileStore,
  );
  const expandHistoryItem = (item: CanonicalOpenAIResponsesInputItem, replay?: { readonly data: unknown }) =>
    (item.type === 'image_generation_call' ? expandImageGenerationCall(item, materializedBlobs, replay) : undefined);

  if (!hasHostedTool) {
    return {
      type: 'active',
      baseToolName: SHIM_TOOL_NAME,
      expandHistoryItem,
    };
  }

  const prepared = prepareImageGenerationConfig(tools, declarations.map(entry => entry.path), materializedBlobs);
  if (!prepared.ok) {
    return {
      type: 'invalid-request',
      message: prepared.error.message,
      param: prepared.error.param,
      code: prepared.error.code,
    };
  }
  const config = prepared.config;
  const inspectSources = createImageSourceInspector(materializedBlobs);
  const initialInspection = inspectSources(payload.input);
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
    createExternalImageFetcher(scope.services.externalResourceFetcher),
    scope.signal,
  );
  const remoteInputs = initialInspection.sources.filter(isRemoteImageSource);
  const materializedInputs = await materializer.inputs(remoteInputs);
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

  let imageDispatchCount = 0;

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem,
    hosted: {
      hostedTypes: ['image_generation'],
      recognizeHostedTool: recognizeImageGenerationTool,
      buildFunctionTool: buildImageGenerationFunctionTool,
      dispatcher: ({ intercepted, currentInput, producerCtx }) => {
        const promptArg = intercepted.parsedArguments !== null && typeof intercepted.parsedArguments.prompt === 'string'
          ? intercepted.parsedArguments.prompt
          : '';
        const id = synthesizeImageGenerationCallId();
        const operation = resolveImageOperation(materializedConfig, inspectSources(currentInput));
        if (!operation.ok) {
          throw new Error(`image_generation live source invariant violated after request validation: ${operation.error.message}`);
        }
        const sources = operation.sources.map(source =>
          (isRemoteImageSource(source) ? materializer.cached(source) : source));

        const budgetExhausted = imageDispatchCount >= IMAGE_ITERATION_CAP;
        if (!budgetExhausted) imageDispatchCount += 1;

        return [{
          id,
          startItem: { type: 'image_generation_call', status: 'in_progress' },
          startEvents: [
            { type: 'response.image_generation_call.in_progress' },
            { type: 'response.image_generation_call.generating' },
          ],
          async *run(): AsyncGenerator<HostedToolLifecycleEvent, HostedToolSlotReturn> {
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
            return yield* runImageSubRequestWithRetries({
              prompt: promptArg,
              action: operation.action,
              isEdit: operation.action === 'edit',
              sources,
              config: materializedConfig,
              producerCtx,
            });
          },
        }];
      },
    },
  };
};
