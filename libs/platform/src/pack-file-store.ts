import {
  openFileStoreWriteStream,
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
  type FileStoreWriteStream,
} from './file-store.ts';

// Forward byte gaps up to this size are drained from the already-open pack
// stream rather than issuing a fresh ranged `getStream()` against the
// underlying FileStore.
const PACK_SEQUENTIAL_SKIP_LIMIT_BYTES = 64 * 1024;

export interface PackFileStoreOptions {
  readonly underlying: FileStore;
  readonly allocatePackFileKey: () => Promise<string>;
  readonly virtualKeyPrefix: string;
}

interface ActivePackReader {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  carry: Uint8Array | null;
  cursor: number;
}

const cancelReaderQuietly = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): Promise<void> => {
  try {
    await reader.cancel(reason);
  } catch {
    // Best-effort teardown: ignore cancel rejections from errored or failing streams.
  } finally {
    reader.releaseLock();
  }
};

const resolveEntryRange = (
  entry: FileStoreByteRange,
  valid: FileStoreByteRange | undefined,
): FileStoreByteRange => {
  if (valid === undefined) return entry;
  if (valid.offset >= entry.length) {
    return { offset: entry.offset + entry.length, length: 0 };
  }
  return { offset: entry.offset + valid.offset, length: Math.min(valid.length, entry.length - valid.offset) };
};

// Request-scoped `FileStore` overlay that packs every write under
// `virtualKeyPrefix` into one lazily opened object in `underlying`, while
// forwarding all other keys directly to `underlying`.
//
// Sequential `getStream()` calls over packed entries share a parked cursor
// reader so in-order reads issue a single underlying `getStream()`.
export class PackFileStore implements FileStore {
  private readonly underlying: FileStore;
  private readonly allocatePackFileKey: () => Promise<string>;
  private readonly virtualKeyPrefix: string;

  private readonly index = new Map<string, FileStoreByteRange>();
  private phase: 'writing' | 'readable' | 'closed' = 'writing';
  private packWriter: FileStoreWriteStream | null = null;
  private packKey: string | null = null;
  private bytesWritten = 0;
  private totalPackBytes = 0;
  private writingSlice = false;
  private parked: ActivePackReader | null = null;

  constructor(options: PackFileStoreOptions) {
    if (options.virtualKeyPrefix.length === 0) {
      throw new Error('PackFileStore: virtualKeyPrefix must be non-empty');
    }
    this.underlying = options.underlying;
    this.allocatePackFileKey = options.allocatePackFileKey;
    this.virtualKeyPrefix = options.virtualKeyPrefix;
  }

  private isVirtualKey(key: string): boolean {
    return key.startsWith(this.virtualKeyPrefix);
  }

  private async ensurePackWriter(): Promise<FileStoreWriteStream> {
    if (this.packWriter !== null) return this.packWriter;
    const key = await this.allocatePackFileKey();
    this.packKey = key;
    this.packWriter = openFileStoreWriteStream(this.underlying, key);
    return this.packWriter;
  }

  private async writeVirtualEntry(
    key: string,
    writeBody: (ensureWriter: () => Promise<FileStoreWriteStream>) => Promise<void>,
  ): Promise<void> {
    if (this.phase !== 'writing') {
      throw new Error(`PackFileStore: cannot write virtual key after ${this.phase} (${key})`);
    }
    if (this.writingSlice) {
      throw new Error(`PackFileStore: concurrent writes to pack are not supported (${key})`);
    }
    if (this.index.has(key)) {
      throw new Error(`PackFileStore: duplicate virtual key (${key})`);
    }

    this.writingSlice = true;
    try {
      const startOffset = this.bytesWritten;
      await writeBody(() => this.ensurePackWriter());
      this.index.set(key, { offset: startOffset, length: this.bytesWritten - startOffset });
    } finally {
      this.writingSlice = false;
    }
  }

  private resolveVirtualRead(
    key: string,
    range: FileStoreByteRange | undefined,
  ): { readonly packKey: string; readonly resolved: FileStoreByteRange } | null {
    if (this.phase === 'writing') {
      throw new Error(`PackFileStore: cannot read virtual key before commit() (${key})`);
    }
    const valid = range === undefined ? undefined : validateFileStoreByteRange(range);
    if (this.phase === 'closed' || this.packKey === null) return null;
    const entry = this.index.get(key);
    if (entry === undefined) return null;
    return { packKey: this.packKey, resolved: resolveEntryRange(entry, valid) };
  }

  getPackFileKey(): string | null {
    return this.packKey;
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    if (!this.isVirtualKey(key)) {
      await this.underlying.put(key, body);
      return;
    }
    await this.writeVirtualEntry(key, async ensureWriter => {
      const writer = await ensureWriter();
      if (body.byteLength > 0) {
        await writer.write(body);
        this.bytesWritten += body.byteLength;
      }
    });
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    if (!this.isVirtualKey(key)) {
      await this.underlying.putStream(key, body);
      return;
    }
    await this.writeVirtualEntry(key, async ensureWriter => {
      const reader = body.getReader();
      try {
        const writer = await ensureWriter();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) {
            throw new TypeError('PackFileStore: putStream yielded a non-Uint8Array chunk');
          }
          if (value.byteLength === 0) continue;
          await writer.write(value);
          this.bytesWritten += value.byteLength;
        }
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {
          // Preserve the causal upload or stream error.
        }
        throw error;
      } finally {
        reader.releaseLock();
      }
    });
  }

  async commit(): Promise<string | null> {
    if (this.phase !== 'writing') {
      throw new Error(`PackFileStore: cannot commit in phase '${this.phase}'`);
    }
    const writer = this.packWriter;
    this.packWriter = null;
    if (writer !== null) {
      try {
        await writer.finish();
      } catch (error) {
        this.phase = 'closed';
        throw error;
      }
    }
    this.totalPackBytes = this.bytesWritten;
    this.phase = 'readable';
    return this.packKey;
  }

  async close(reason?: unknown): Promise<void> {
    this.phase = 'closed';
    const writer = this.packWriter;
    this.packWriter = null;
    const parked = this.parked;
    this.parked = null;
    await Promise.all([
      writer === null ? Promise.resolve() : writer.abort(reason),
      parked === null ? Promise.resolve() : cancelReaderQuietly(parked.reader, reason),
    ]);
  }

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    if (!this.isVirtualKey(key)) {
      return range === undefined
        ? await this.underlying.get(key)
        : await this.underlying.get(key, range);
    }
    const target = this.resolveVirtualRead(key, range);
    if (target === null) return null;
    if (target.resolved.length === 0) return new Uint8Array(0);
    return await this.underlying.get(target.packKey, target.resolved);
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    if (!this.isVirtualKey(key)) {
      return range === undefined
        ? await this.underlying.getStream(key)
        : await this.underlying.getStream(key, range);
    }
    const target = this.resolveVirtualRead(key, range);
    if (target === null) return null;
    if (target.resolved.length === 0) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }

    const { packKey, resolved } = target;
    const targetOffset = resolved.offset;
    let remaining = resolved.length;
    let active: ActivePackReader | null = null;
    let cancelled = false;

    const releaseActive = async (reason?: unknown): Promise<void> => {
      if (active === null) return;
      const toCancel = active;
      active = null;
      await cancelReaderQuietly(toCancel.reader, reason);
    };

    const readFromActive = async (
      maxBytes: number,
      truncationDetail: string,
    ): Promise<Uint8Array | null> => {
      for (;;) {
        const readerState = active!;
        let chunk: Uint8Array;
        if (readerState.carry !== null) {
          chunk = readerState.carry;
          readerState.carry = null;
        } else {
          const step = await readerState.reader.read();
          if (cancelled) return null;
          if (step.done) {
            readerState.reader.releaseLock();
            active = null;
            throw new Error(`PackFileStore: underlying pack object truncated ${truncationDetail} (${packKey})`);
          }
          if (step.value.byteLength === 0) continue;
          chunk = step.value;
        }
        const take = Math.min(chunk.byteLength, maxBytes);
        if (chunk.byteLength > take) {
          readerState.carry = chunk.subarray(take);
          chunk = chunk.subarray(0, take);
        }
        readerState.cursor += take;
        return chunk;
      }
    };

    const acquireReader = async (): Promise<boolean> => {
      const parked = this.parked;
      if (parked !== null) {
        if (parked.cursor === targetOffset) {
          this.parked = null;
          active = parked;
          return true;
        }
        if (
          targetOffset > parked.cursor
          && targetOffset - parked.cursor <= PACK_SEQUENTIAL_SKIP_LIMIT_BYTES
        ) {
          this.parked = null;
          active = parked;
          let toSkip = targetOffset - parked.cursor;
          while (toSkip > 0) {
            const skipped = await readFromActive(toSkip, 'while skipping');
            if (skipped === null) return false;
            toSkip -= skipped.byteLength;
          }
          return true;
        }
        this.parked = null;
        await cancelReaderQuietly(parked.reader);
      }

      if (this.phase !== 'readable') {
        throw new Error(`PackFileStore: pack closed before reading (${packKey})`);
      }
      const stream = targetOffset === 0
        ? await this.underlying.getStream(packKey)
        : await this.underlying.getStream(packKey, {
            offset: targetOffset,
            length: this.totalPackBytes - targetOffset,
          });
      if (cancelled) {
        if (stream !== null) {
          await stream.cancel().catch(() => {});
        }
        return false;
      }
      if (stream === null) {
        throw new Error(`PackFileStore: underlying pack object missing: ${packKey}`);
      }
      active = {
        reader: stream.getReader(),
        carry: null,
        cursor: targetOffset,
      };
      return true;
    };

    return new ReadableStream<Uint8Array>({
      pull: async controller => {
        if (cancelled) return;
        try {
          if (active === null) {
            if (!(await acquireReader())) return;
            if (cancelled) {
              await releaseActive();
              return;
            }
          }

          const chunk = await readFromActive(remaining, 'before expected end');
          if (chunk === null) return;
          remaining -= chunk.byteLength;
          controller.enqueue(chunk);
          if (remaining === 0) {
            const finished = active!;
            active = null;
            await this.parkOrClose(finished);
            controller.close();
          }
        } catch (error) {
          await releaseActive(error);
          if (!cancelled) throw error;
        }
      },
      cancel: async reason => {
        cancelled = true;
        await releaseActive(reason);
      },
    }, { highWaterMark: 0 });
  }

  private async parkOrClose(readerState: ActivePackReader): Promise<void> {
    if (this.phase !== 'readable' || readerState.cursor >= this.totalPackBytes) {
      await cancelReaderQuietly(readerState.reader);
      return;
    }
    if (this.parked !== null) {
      const previous = this.parked;
      this.parked = null;
      await cancelReaderQuietly(previous.reader);
    }
    this.parked = readerState;
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    const passThrough: string[] = [];
    for (const key of keys) {
      if (this.isVirtualKey(key)) {
        this.index.delete(key);
      } else {
        passThrough.push(key);
      }
    }
    if (passThrough.length > 0) {
      await this.underlying.deleteKeys(passThrough);
    }
  }
}
