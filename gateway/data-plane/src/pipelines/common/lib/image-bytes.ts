import { toOwnedBytes } from './http-response.ts';
import {
  decodeForgivingBase64,
  encodeBase64,
  encodeHex,
  externalBlobRange,
  unspillLazyText,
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

const readBlobPrefix = async (
  blob: ExternalBlobRef,
  maxBytes: number,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array> => {
  const targetBytes = Math.min(maxBytes, blob.rawByteLength);
  if (targetBytes <= 0) return new Uint8Array(0);
  const stream = blob.byteOffset === undefined
    ? await fileStore.getStream(blob.fileKey)
    : await fileStore.getStream(blob.fileKey, { offset: blob.byteOffset, length: targetBytes });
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

export const readLazyImageHeaderPrefix = async (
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

export const readVerifiedBinaryBlobBytes = async (
  blob: ExternalBlobRef,
  fileStore: LazyTextBlobStore,
): Promise<Uint8Array<ArrayBuffer>> => {
  const range = externalBlobRange(blob);
  const bytes = range === undefined
    ? await fileStore.get(blob.fileKey)
    : await fileStore.get(blob.fileKey, range);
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

export const unspillLazyImageBytes = async (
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
