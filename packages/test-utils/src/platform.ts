import type { FileStore, ImageProcessor } from '@floway-dev/platform';

export class MemoryFileStore implements FileStore {
  private readonly files = new Map<string, Uint8Array>();

  async put(key: string, body: Uint8Array): Promise<void> {
    this.files.set(key, body.slice());
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.files.get(key)?.slice() ?? null;
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.files.delete(key);
  }
}

// In-memory passthrough stub for tests where no WebP codec is available.
export const createInMemoryImageProcessor = (): ImageProcessor => ({
  compressToWebp: input => Promise.resolve(input),
});
