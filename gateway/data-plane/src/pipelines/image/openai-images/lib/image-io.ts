import { createExternalImageFetcher } from '../../../chat/common/index.ts';
import {
  toOwnedBytes,
  type GatewayServices,
} from '../../../common/index.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeBase64,
  encodeHex,
  isImageMediaType,
  isLazyText,
  isLazyUploadedFile,
  matchInlineDataUrlPrefix,
  mediaTypeEssence,
  parseBase64ImageDataUrl,
  strictBinaryLazyBase64DecodedByteLength,
  unspillLazyText,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobStore,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsSource } from '@floway-dev/protocols/openai-images';
import type { GeminiInlineImagePart } from '@floway-dev/translate/images';

type EditMime = 'image/png' | 'image/jpeg' | 'image/webp';

const EDIT_MIME_ALIASES: Readonly<Record<string, EditMime>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

const IMAGE_HEADER_SNIFF_BYTES = 12;

const editSupportedMime = (mime: string): EditMime | null => {
  const canonical = EDIT_MIME_ALIASES[mime] ?? mime;
  return canonical === 'image/png' || canonical === 'image/jpeg' || canonical === 'image/webp'
    ? canonical
    : null;
};

const editFileExt = (mime: EditMime): string =>
  (mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png');

export const sniffImageMimeFromPrefix = (bytes: Uint8Array): string | null => {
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

export const prepareUploadedImageFromGeminiInline = async (
  raw: GeminiInlineImagePart,
  index: number,
  services: Pick<GatewayServices, 'fileStore' | 'imageProcessor'>,
): Promise<UploadedFile> => {
  if (isLazyText(raw.data)) {
    const byteLength = strictBinaryLazyBase64DecodedByteLength(raw.data);
    if (byteLength !== null) {
      const prefix = await readLazyImageHeaderPrefix(raw.data, IMAGE_HEADER_SNIFF_BYTES, services.fileStore);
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
      const bytes = await unspillLazyImageBytes(raw.data, services.fileStore);
      const webp = toOwnedBytes(await services.imageProcessor.compressToWebp(bytes, null));
      return {
        name: `image_${index}.webp`,
        mediaType: 'image/webp',
        bytes: webp,
      };
    }
    const text = await unspillLazyText(raw.data, services.fileStore);
    return await prepareEagerUploadedImage(raw.mimeType, text, index, services.imageProcessor);
  }
  return await prepareEagerUploadedImage(raw.mimeType, raw.data, index, services.imageProcessor);
};

export const resolveGeminiPromptSegments = async (
  segments: readonly TextValue[],
  fileStore: LazyTextBlobStore,
): Promise<string> => {
  const resolved: string[] = [];
  for (const segment of segments) {
    const text = isLazyText(segment)
      ? await unspillLazyText(segment, fileStore)
      : segment;
    const trimmed = text.trim();
    if (trimmed.length > 0) resolved.push(trimmed);
  }
  return resolved.join('\n\n').trim();
};

export type ResolvedEditImagesResult =
  | { readonly ok: true; readonly images: readonly GeminiInlineImagePart[] }
  | { readonly ok: false; readonly message: string };

const resolveInlineDataUrlSource = async (
  imageUrl: TextValue,
  index: number,
  fileStore: LazyTextBlobStore,
): Promise<{ readonly ok: true; readonly image: GeminiInlineImagePart } | { readonly ok: false; readonly message: string }> => {
  if (isLazyText(imageUrl)) {
    const matched = matchInlineDataUrlPrefix(imageUrl);
    if (matched !== null) {
      const essence = mediaTypeEssence(matched.mimeType);
      if (essence === null || !isImageMediaType(essence)) {
        return { ok: false, message: `images[${index}] has unsupported non-image MIME type '${matched.mimeType}'.` };
      }
      return { ok: true, image: { mimeType: essence, data: matched.rest } };
    }
    const text = await unspillLazyText(imageUrl, fileStore);
    const parsed = parseBase64ImageDataUrl(text);
    if (parsed === null) {
      return { ok: false, message: `images[${index}] image_url is not a valid base64 image data URL.` };
    }
    return { ok: true, image: { mimeType: parsed.mimeType, data: parsed.base64 } };
  }
  const parsed = parseBase64ImageDataUrl(imageUrl);
  if (parsed === null) {
    return { ok: false, message: `images[${index}] image_url is not a valid base64 image data URL.` };
  }
  return { ok: true, image: { mimeType: parsed.mimeType, data: parsed.base64 } };
};

export const resolveOpenAIImagesEditsSourcesToGemini = async (
  sources: readonly OpenAIImagesEditsSource[],
  services: Pick<GatewayServices, 'fileStore'>,
  signal: AbortSignal,
): Promise<ResolvedEditImagesResult> => {
  const fetcher = createExternalImageFetcher();
  const images: GeminiInlineImagePart[] = [];

  for (const [index, source] of sources.entries()) {
    if (source.type === 'upload') {
      if (isLazyUploadedFile(source.file)) {
        const declared = mediaTypeEssence(source.file.mediaType);
        let mimeType = declared !== null && isImageMediaType(declared) ? declared : null;
        if (mimeType === null) {
          const prefix = await readLazyImageHeaderPrefix(
            source.file.lazyBase64,
            IMAGE_HEADER_SNIFF_BYTES,
            services.fileStore,
          );
          mimeType = sniffImageMimeFromPrefix(prefix);
        }
        if (mimeType === null) {
          return {
            ok: false,
            message: `images[${index}] has unsupported image MIME type '${source.file.mediaType}'.`,
          };
        }
        images.push({ mimeType, data: source.file.lazyBase64 });
        continue;
      }
      const sniffed = sniffImageMimeFromPrefix(source.file.bytes);
      const declared = mediaTypeEssence(source.file.mediaType);
      const mimeType = sniffed ?? (declared !== null && isImageMediaType(declared) ? declared : null);
      if (mimeType === null) {
        return {
          ok: false,
          message: `images[${index}] has unsupported image MIME type '${source.file.mediaType}'.`,
        };
      }
      images.push({ mimeType, data: encodeBase64(source.file.bytes) });
      continue;
    }

    if (source.type === 'inline') {
      const resolved = await resolveInlineDataUrlSource(source.reference.image_url, index, services.fileStore);
      if (!resolved.ok) return resolved;
      images.push(resolved.image);
      continue;
    }

    if (source.reference.file_id !== undefined) {
      return {
        ok: false,
        message: "Gemini image targets do not support 'file_id' image references.",
      };
    }

    const rawUrl = isLazyText(source.reference.image_url)
      ? await unspillLazyText(source.reference.image_url, services.fileStore)
      : source.reference.image_url;
    const inlineParsed = parseBase64ImageDataUrl(rawUrl);
    if (inlineParsed !== null) {
      images.push({ mimeType: inlineParsed.mimeType, data: inlineParsed.base64 });
      continue;
    }

    const fetched = await fetcher(rawUrl, signal);
    if (fetched.type !== 'success') {
      const detail = fetched.type === 'http-error'
        ? `HTTP ${fetched.status}`
        : fetched.type === 'too-large'
          ? `exceeded ${fetched.limitBytes} byte limit`
          : fetched.type === 'transport-error'
            ? (fetched.error instanceof Error ? fetched.error.message : String(fetched.error))
            : fetched.type;
      return {
        ok: false,
        message: `Failed to fetch images[${index}] reference URL: ${detail}.`,
      };
    }

    const sniffed = sniffImageMimeFromPrefix(fetched.data);
    const declared = fetched.mediaType !== null ? mediaTypeEssence(fetched.mediaType) : null;
    const mimeType = sniffed ?? (declared !== null && isImageMediaType(declared) ? declared : null);
    if (mimeType === null) {
      return {
        ok: false,
        message: `Fetched images[${index}] reference URL did not contain a supported image.`,
      };
    }
    images.push({ mimeType, data: encodeBase64(fetched.data) });
  }

  return { ok: true, images };
};
