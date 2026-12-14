import { sha256 } from '@noble/hashes/sha2.js';
import { hex } from '@scure/base';

import type { FileStore } from './file-store.ts';

export interface VerifiedBlobDescriptor {
  readonly fileKey: string;
  readonly rawByteLength: number;
  readonly sha256: string;
}

export type VerifiedBlobErrorCode =
  | 'open-failed'
  | 'missing'
  | 'reader-failed'
  | 'read-failed'
  | 'invalid-chunk'
  | 'size-mismatch'
  | 'hash-mismatch';

export class VerifiedBlobError extends Error {
  override readonly name = 'VerifiedBlobError';
  readonly code: VerifiedBlobErrorCode;
  readonly fileKey: string;

  constructor(
    code: VerifiedBlobErrorCode,
    fileKey: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.fileKey = fileKey;
  }
}

// Wraps an opened blob byte stream to verify exact byte length and SHA-256
// digest incrementally without buffering the blob in memory. Verification runs
// before EOF is emitted so corrupt or truncated blobs always fail before the
// consumer closes cleanly.
export const verifyBlobStream = (
  stream: ReadableStream<Uint8Array>,
  descriptor: VerifiedBlobDescriptor,
): ReadableStream<Uint8Array> => {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch (cause) {
    throw new VerifiedBlobError(
      'reader-failed',
      descriptor.fileKey,
      `Failed to acquire reader for blob stream ${descriptor.fileKey}`,
      { cause },
    );
  }

  const hasher = sha256.create();
  let bytesRead = 0;
  let finished = false;
  let cancelled = false;
  let released = false;

  const cancelAndRelease = async (reason?: unknown): Promise<void> => {
    if (released) return;
    released = true;
    if (!finished) {
      try {
        await reader.cancel(reason);
      } catch {
        // Underlying stream may already be closed or errored.
      }
    }
    reader.releaseLock();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      try {
        for (;;) {
          let step: ReadableStreamReadResult<Uint8Array>;
          try {
            step = await reader.read();
          } catch (cause) {
            if (cancelled) return;
            throw new VerifiedBlobError(
              'read-failed',
              descriptor.fileKey,
              `Failed reading blob stream ${descriptor.fileKey}`,
              { cause },
            );
          }
          if (cancelled) return;

          if (step.done) {
            finished = true;
            if (!released) {
              released = true;
              reader.releaseLock();
            }
            if (bytesRead !== descriptor.rawByteLength) {
              throw new VerifiedBlobError(
                'size-mismatch',
                descriptor.fileKey,
                `Blob size mismatch for ${descriptor.fileKey}: expected ${descriptor.rawByteLength}, got ${bytesRead}`,
              );
            }
            const actualSha256 = hex.encode(hasher.digest());
            if (actualSha256 !== descriptor.sha256) {
              throw new VerifiedBlobError(
                'hash-mismatch',
                descriptor.fileKey,
                `Blob hash mismatch for ${descriptor.fileKey}`,
              );
            }
            controller.close();
            return;
          }

          const chunk = step.value;
          if (!(chunk instanceof Uint8Array)) {
            throw new VerifiedBlobError(
              'invalid-chunk',
              descriptor.fileKey,
              `Blob stream yielded a non-Uint8Array chunk: ${descriptor.fileKey}`,
            );
          }
          if (chunk.byteLength === 0) continue;

          bytesRead += chunk.byteLength;
          if (bytesRead > descriptor.rawByteLength) {
            throw new VerifiedBlobError(
              'size-mismatch',
              descriptor.fileKey,
              `Blob size mismatch for ${descriptor.fileKey}: exceeded expected ${descriptor.rawByteLength} bytes`,
            );
          }
          hasher.update(chunk);
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
        if (cancelled) return;
        await cancelAndRelease(error);
        throw error;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await cancelAndRelease(reason);
    },
  }, { highWaterMark: 0 });
};

export const openVerifiedBlobStream = async (
  store: Pick<FileStore, 'getStream'>,
  descriptor: VerifiedBlobDescriptor,
): Promise<ReadableStream<Uint8Array>> => {
  let stream: ReadableStream<Uint8Array> | null;
  try {
    stream = await store.getStream(descriptor.fileKey);
  } catch (cause) {
    throw new VerifiedBlobError(
      'open-failed',
      descriptor.fileKey,
      `Failed to open blob stream ${descriptor.fileKey}`,
      { cause },
    );
  }
  if (stream === null) {
    throw new VerifiedBlobError(
      'missing',
      descriptor.fileKey,
      `Blob missing: ${descriptor.fileKey}`,
    );
  }
  return verifyBlobStream(stream, descriptor);
};
