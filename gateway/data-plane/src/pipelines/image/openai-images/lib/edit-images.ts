import {
  createExternalImageFetcher,
  editFileExt,
  editSupportedMime,
  IMAGE_HEADER_SNIFF_BYTES,
  readLazyImageHeaderPrefix,
  sniffImageMimeFromPrefix,
  toOwnedBytes,
  unspillLazyImageBytes,
  type GatewayServices,
} from '../../../common/index.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeBase64,
  isImageMediaType,
  isLazyText,
  isLazyUploadedFile,
  matchInlineDataUrlPrefix,
  mediaTypeEssence,
  parseBase64ImageDataUrl,
  strictBinaryLazyBase64DecodedByteLength,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsSource } from '@floway-dev/protocols/openai-images';
import type { TranslateInputError } from '@floway-dev/translate';
import type { CanonicalInlineImage } from '@floway-dev/translate/images';

type PreparedUploadResult =
  | { readonly ok: true; readonly file: UploadedFile }
  | { readonly ok: false; readonly message: string };

const decodeBase64InputBytes = (
  base64: string,
): { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> } | { readonly ok: false; readonly message: string } => {
  try {
    return { ok: true, bytes: toOwnedBytes(decodeForgivingBase64(base64)) };
  } catch (error) {
    return {
      ok: false,
      message: `Failed to decode input image: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const transcodeInputImageToWebp = async (
  bytes: Uint8Array<ArrayBuffer>,
  index: number,
  imageProcessor: ImageProcessor,
): Promise<PreparedUploadResult> => {
  try {
    const webp = toOwnedBytes(await imageProcessor.compressToWebp(bytes, null));
    return {
      ok: true,
      file: {
        name: `image_${index}.webp`,
        mediaType: 'image/webp',
        bytes: webp,
      },
    };
  } catch (error) {
    return {
      ok: false,
      message: `Failed to decode input image: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const prepareEagerUploadedImage = async (
  suppliedMime: string,
  base64: string,
  index: number,
  imageProcessor: ImageProcessor,
): Promise<PreparedUploadResult> => {
  const decoded = decodeBase64InputBytes(base64);
  if (!decoded.ok) return decoded;
  const effectiveMime = sniffImageMimeFromPrefix(decoded.bytes) ?? suppliedMime;
  const supported = editSupportedMime(effectiveMime);
  if (supported !== null) {
    return {
      ok: true,
      file: {
        name: `image_${index}.${editFileExt(supported)}`,
        mediaType: supported,
        bytes: decoded.bytes,
      },
    };
  }
  return await transcodeInputImageToWebp(decoded.bytes, index, imageProcessor);
};

// Converts an inline base64 image (eager or lazy-spilled) into an OpenAI Images
// Edits upload file. Returns `{ ok: false }` only for invalid client base64 or
// undecodable image bytes so infrastructure `fileStore` integrity errors panic
// as 500 rather than being masked as client 400s.
export const prepareOpenAIImagesEditsUploadFromInline = async (
  raw: CanonicalInlineImage,
  index: number,
  services: Pick<GatewayServices, 'fileStore' | 'imageProcessor'>,
): Promise<PreparedUploadResult> => {
  if (isLazyText(raw.data)) {
    const byteLength = strictBinaryLazyBase64DecodedByteLength(raw.data);
    if (byteLength !== null) {
      const prefix = await readLazyImageHeaderPrefix(raw.data, IMAGE_HEADER_SNIFF_BYTES, services.fileStore);
      const effectiveMime = sniffImageMimeFromPrefix(prefix) ?? raw.mimeType;
      const supported = editSupportedMime(effectiveMime);
      if (supported !== null) {
        return {
          ok: true,
          file: {
            name: `image_${index}.${editFileExt(supported)}`,
            mediaType: supported,
            lazyBase64: raw.data,
            byteLength,
          },
        };
      }
      const bytes = await unspillLazyImageBytes(raw.data, services.fileStore);
      return await transcodeInputImageToWebp(bytes, index, services.imageProcessor);
    }
    const text = await unspillLazyText(raw.data, services.fileStore);
    return await prepareEagerUploadedImage(raw.mimeType, text, index, services.imageProcessor);
  }
  return await prepareEagerUploadedImage(raw.mimeType, raw.data, index, services.imageProcessor);
};

const inputError = (
  message: string,
  options?: Omit<TranslateInputError, 'type' | 'message'>,
): TranslateInputError => ({ type: 'input-error', message, ...options });

const resolveInlineDataUrlSource = async (
  imageUrl: TextValue,
  index: number,
  fileStore: LazyTextBlobStore,
): Promise<{ readonly type: 'ok'; readonly image: CanonicalInlineImage } | TranslateInputError> => {
  const param = `images[${index}].image_url`;
  if (isLazyText(imageUrl)) {
    const matched = matchInlineDataUrlPrefix(imageUrl);
    if (matched !== null) {
      const essence = mediaTypeEssence(matched.mimeType);
      if (essence === null || !isImageMediaType(essence)) {
        return inputError(
          `images[${index}] has unsupported non-image MIME type '${matched.mimeType}'.`,
          { param, code: 'invalid_value' },
        );
      }
      return { type: 'ok', image: { mimeType: essence, data: matched.rest } };
    }
    const text = await unspillLazyText(imageUrl, fileStore);
    const parsed = parseBase64ImageDataUrl(text);
    if (parsed === null) {
      return inputError(
        `images[${index}] image_url is not a valid base64 image data URL.`,
        { param, code: 'invalid_value' },
      );
    }
    return { type: 'ok', image: { mimeType: parsed.mimeType, data: parsed.base64 } };
  }
  const parsed = parseBase64ImageDataUrl(imageUrl);
  if (parsed === null) {
    return inputError(
      `images[${index}] image_url is not a valid base64 image data URL.`,
      { param, code: 'invalid_value' },
    );
  }
  return { type: 'ok', image: { mimeType: parsed.mimeType, data: parsed.base64 } };
};

export type ResolveEditSourcesResult =
  | { readonly type: 'ok'; readonly images: readonly CanonicalInlineImage[] }
  | { readonly type: 'aborted' }
  | TranslateInputError;

export const resolveOpenAIImagesEditsSourcesToInline = async (
  sources: readonly OpenAIImagesEditsSource[],
  services: Pick<GatewayServices, 'fileStore' | 'externalResourceFetcher'>,
  signal: AbortSignal,
): Promise<ResolveEditSourcesResult> => {
  const fetcher = createExternalImageFetcher(services.externalResourceFetcher);
  const images: CanonicalInlineImage[] = [];

  for (const [index, source] of sources.entries()) {
    if (signal.aborted) return { type: 'aborted' };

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
          return inputError(
            `images[${index}] has unsupported image MIME type '${source.file.mediaType}'.`,
            { param: `images[${index}]`, code: 'invalid_value' },
          );
        }
        images.push({ mimeType, data: source.file.lazyBase64 });
        continue;
      }
      const sniffed = sniffImageMimeFromPrefix(source.file.bytes);
      const declared = mediaTypeEssence(source.file.mediaType);
      const mimeType = sniffed ?? (declared !== null && isImageMediaType(declared) ? declared : null);
      if (mimeType === null) {
        return inputError(
          `images[${index}] has unsupported image MIME type '${source.file.mediaType}'.`,
          { param: `images[${index}]`, code: 'invalid_value' },
        );
      }
      images.push({ mimeType, data: encodeBase64(source.file.bytes) });
      continue;
    }

    if (source.type === 'inline') {
      const resolved = await resolveInlineDataUrlSource(source.reference.image_url, index, services.fileStore);
      if (resolved.type === 'input-error') return resolved;
      images.push(resolved.image);
      continue;
    }

    if (source.reference.file_id !== undefined) {
      return inputError(
        "Translated image targets do not support 'file_id' image references.",
        { param: `images[${index}].file_id`, code: 'invalid_value' },
      );
    }

    // Keep large `data:` URLs passed on `reference` sources zero-copy before
    // falling back to unspilling remote HTTP(S) URLs.
    if (isLazyText(source.reference.image_url) && matchInlineDataUrlPrefix(source.reference.image_url) !== null) {
      const resolved = await resolveInlineDataUrlSource(source.reference.image_url, index, services.fileStore);
      if (resolved.type === 'input-error') return resolved;
      images.push(resolved.image);
      continue;
    }

    const rawUrl = isLazyText(source.reference.image_url)
      ? await unspillLazyText(source.reference.image_url, services.fileStore)
      : source.reference.image_url;
    const inlineParsed = parseBase64ImageDataUrl(rawUrl);
    if (inlineParsed !== null) {
      images.push({ mimeType: inlineParsed.mimeType, data: inlineParsed.base64 });
      continue;
    }

    let fetched: Awaited<ReturnType<typeof fetcher>>;
    try {
      fetched = await fetcher(rawUrl, signal);
    } catch (error) {
      if (signal.aborted) return { type: 'aborted' };
      throw error;
    }
    if (fetched.type !== 'success') {
      if (signal.aborted) return { type: 'aborted' };
      const detail = fetched.type === 'http-error'
        ? `HTTP ${fetched.status}`
        : fetched.type === 'too-large'
          ? `exceeded ${fetched.limitBytes} byte limit`
          : fetched.type === 'transport-error'
            ? (fetched.error instanceof Error ? fetched.error.message : String(fetched.error))
            : fetched.type;
      return inputError(
        `Failed to fetch images[${index}] reference URL: ${detail}.`,
        { param: 'url', code: 'invalid_value' },
      );
    }

    const sniffed = sniffImageMimeFromPrefix(fetched.data);
    const declared = fetched.mediaType !== null ? mediaTypeEssence(fetched.mediaType) : null;
    const mimeType = sniffed ?? (declared !== null && isImageMediaType(declared) ? declared : null);
    if (mimeType === null) {
      return inputError(
        `Fetched images[${index}] reference URL did not contain a supported image.`,
        { param: 'url', code: 'invalid_value' },
      );
    }
    images.push({ mimeType, data: encodeBase64(fetched.data) });
  }

  return { type: 'ok', images };
};
