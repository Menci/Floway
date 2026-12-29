import { toOwnedBytes } from './http-response.ts';
import {
  LazyTextBlobError,
  readLazyBase64Prefix,
  readLazyBinaryBytes,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';

export type EditMime = 'image/png' | 'image/jpeg' | 'image/webp';

const EDIT_MIME_ALIASES: Readonly<Record<string, EditMime>> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
};

export const IMAGE_HEADER_SNIFF_BYTES = 12;

export const editSupportedMime = (mime: string): EditMime | null => {
  const canonical = EDIT_MIME_ALIASES[mime] ?? mime;
  return canonical === 'image/png' || canonical === 'image/jpeg' || canonical === 'image/webp'
    ? canonical
    : null;
};

export const editFileExt = (mime: EditMime): string =>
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

export const singleBinaryBlob = (lazy: LazyText): ExternalBlobRef | null => {
  if (lazy.chunks.length !== 1) return null;
  const only = lazy.chunks[0]!;
  return only.kind === 'blob' && only.blob.encoding === 'base64-binary' ? only.blob : null;
};

export const readLazyImageHeaderPrefix = async (
  lazyBase64: LazyText,
  maxDecodedBytes: number,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array> => await readLazyBase64Prefix(lazyBase64, maxDecodedBytes, fileStore);

export const readBinaryBlobBytes = async (
  blob: ExternalBlobRef,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = await fileStore.get(blob.fileKey);
  if (bytes === null) {
    throw new LazyTextBlobError(`External lazy-text blob missing: ${blob.fileKey}`);
  }
  return toOwnedBytes(bytes);
};

export const unspillLazyImageBytes = async (
  lazyBase64: LazyText,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => toOwnedBytes(await readLazyBinaryBytes(lazyBase64, fileStore));
