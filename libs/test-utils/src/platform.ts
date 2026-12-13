import type { FileStore, FileStorePutStreamOptions, ImageProcessor } from '@floway-dev/platform';

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!.slice();
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export class MemoryFileStore implements FileStore {
  private readonly files = new Map<string, Uint8Array>();

  async put(key: string, body: Uint8Array): Promise<void> {
    this.files.set(key, body.slice());
  }

  async putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    options?: FileStorePutStreamOptions,
  ): Promise<void> {
    const expectedLength = options?.contentLength;
    if (expectedLength !== undefined && (!Number.isSafeInteger(expectedLength) || expectedLength < 0)) {
      throw new RangeError(`MemoryFileStore: invalid contentLength (${expectedLength})`);
    }
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          throw new TypeError('MemoryFileStore: putStream yielded a non-Uint8Array chunk');
        }
        totalBytes += value.byteLength;
        if (expectedLength !== undefined && totalBytes > expectedLength) {
          throw new RangeError(`MemoryFileStore: stream exceeded declared contentLength (${expectedLength})`);
        }
        if (value.byteLength > 0) chunks.push(value.slice());
      }
      if (expectedLength !== undefined && totalBytes !== expectedLength) {
        throw new RangeError(`MemoryFileStore: stream ended at ${totalBytes} bytes, expected ${expectedLength}`);
      }
      this.files.set(key, concatChunks(chunks, totalBytes));
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Preserve the causal stream/validation failure.
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.files.get(key)?.slice() ?? null;
  }

  async getStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const data = this.files.get(key);
    if (!data) return null;
    let snapshot: Uint8Array | null = data.slice();
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (snapshot !== null && snapshot.byteLength > 0) {
          controller.enqueue(snapshot);
        }
        snapshot = null;
        controller.close();
      },
      cancel() {
        snapshot = null;
      },
    }, { highWaterMark: 0 });
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.files.delete(key);
  }
}

// In-memory passthrough stub for tests where no WebP codec is available.
export const createInMemoryImageProcessor = (): ImageProcessor => ({
  compressToWebp: input => Promise.resolve(input),
});
