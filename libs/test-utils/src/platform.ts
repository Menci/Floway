import {
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
  type ImageProcessor,
} from '@floway-dev/platform';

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

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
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
        if (value.byteLength > 0) chunks.push(value.slice());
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

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    const data = this.files.get(key);
    if (!data) return null;
    if (range === undefined) return data.slice();
    const valid = validateFileStoreByteRange(range);
    return data.slice(valid.offset, valid.offset + valid.length);
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    const data = this.files.get(key);
    if (!data) return null;
    const valid = range === undefined ? null : validateFileStoreByteRange(range);
    let snapshot: Uint8Array | null = valid === null
      ? data.slice()
      : data.slice(valid.offset, valid.offset + valid.length);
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
