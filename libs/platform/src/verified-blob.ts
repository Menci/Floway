import { sha256 } from '@noble/hashes/sha2.js';
import { hex } from '@scure/base';

export interface VerifiedBlobDescriptor {
  readonly fileKey: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export class VerifiedBlobError extends Error {
  override readonly name = 'VerifiedBlobError';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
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
      `Failed to acquire reader for blob stream ${descriptor.fileKey}`,
      { cause },
    );
  }

  const hasher = sha256.create();
  let bytesRead = 0;
  let cancelled = false;
  let released = false;

  const cancelAndRelease = async (reason?: unknown): Promise<void> => {
    if (released) return;
    released = true;
    try {
      await reader.cancel(reason);
    } catch {
      // Underlying stream may already be errored or reject cancel; still release
      // the lock without masking the primary error.
    }
    reader.releaseLock();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          let step: ReadableStreamReadResult<Uint8Array>;
          try {
            step = await reader.read();
          } catch (cause) {
            if (cancelled) return;
            throw new VerifiedBlobError(
              `Failed reading blob stream ${descriptor.fileKey}`,
              { cause },
            );
          }
          if (cancelled) return;

          if (step.done) {
            released = true;
            reader.releaseLock();
            if (bytesRead !== descriptor.byteLength) {
              throw new VerifiedBlobError(
                `Blob size mismatch for ${descriptor.fileKey}: expected ${descriptor.byteLength}, got ${bytesRead}`,
              );
            }
            const actualSha256 = hex.encode(hasher.digest());
            if (actualSha256 !== descriptor.sha256) {
              throw new VerifiedBlobError(`Blob hash mismatch for ${descriptor.fileKey}`);
            }
            controller.close();
            return;
          }

          const chunk = step.value;
          if (!(chunk instanceof Uint8Array)) {
            throw new VerifiedBlobError(
              `Blob stream yielded a non-Uint8Array chunk: ${descriptor.fileKey}`,
            );
          }
          if (chunk.byteLength === 0) continue;

          bytesRead += chunk.byteLength;
          if (bytesRead > descriptor.byteLength) {
            throw new VerifiedBlobError(
              `Blob size mismatch for ${descriptor.fileKey}: exceeded expected ${descriptor.byteLength} bytes`,
            );
          }
          hasher.update(chunk);
          controller.enqueue(chunk);
          return;
        }
      } catch (error) {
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
