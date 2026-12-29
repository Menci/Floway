import {
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
} from './file-store.ts';

// Forward byte gaps up to this size are drained from the already-open pack
// stream rather than issuing a fresh ranged `getStream()` against remote storage.
const PACK_SEQUENTIAL_SKIP_LIMIT_BYTES = 64 * 1024;

export interface PackFileStoreOptions {
  readonly underlying: FileStore;
  readonly allocatePackFileKey: () => Promise<string>;
  readonly virtualKeyPrefix: string;
}

interface PackEntry {
  readonly offset: number;
  readonly length: number;
}

interface PackWriteStream {
  readonly fileKey: string;
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

interface ActivePackReader {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  carry: Uint8Array | null;
  cursor: number;
}

const openPackWriteStream = (
  underlying: FileStore,
  fileKey: string,
): PackWriteStream => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  );
  const writer = writable.getWriter();

  const putPromise = underlying.putStream(fileKey, readable).catch(error => {
    void writer.abort(error).catch(() => {});
    throw error;
  });
  void putPromise.catch(() => {});

  return {
    fileKey,
    async write(chunk: Uint8Array): Promise<void> {
      if (chunk.byteLength === 0) return;
      try {
        await writer.write(chunk);
      } catch (error) {
        await putPromise;
        throw error;
      }
    },
    async finish(): Promise<void> {
      try {
        let closeError: { readonly value: unknown } | null = null;
        try {
          await writer.close();
        } catch (error) {
          closeError = { value: error };
        }
        await putPromise;
        if (closeError !== null) throw closeError.value;
      } finally {
        writer.releaseLock();
      }
    },
    async abort(reason?: unknown): Promise<void> {
      try {
        await writer.abort(reason).catch(() => {});
        await putPromise.catch(() => {});
      } finally {
        writer.releaseLock();
      }
    },
  };
};

const cancelReaderQuietly = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): Promise<void> => {
  try {
    await reader.cancel(reason);
  } catch {
    // Underlying stream may already be closed or errored.
  } finally {
    reader.releaseLock();
  }
};

const resolveEntryRange = (
  entry: PackEntry,
  range: FileStoreByteRange | undefined,
): FileStoreByteRange => {
  if (range === undefined) {
    return { offset: entry.offset, length: entry.length };
  }
  const valid = validateFileStoreByteRange(range);
  if (valid.offset >= entry.length) {
    return { offset: entry.offset + entry.length, length: 0 };
  }
  const clampedLength = Math.min(valid.length, entry.length - valid.offset);
  return { offset: entry.offset + valid.offset, length: clampedLength };
};

// Request-scoped `FileStore` overlay that packs every write under
// `virtualKeyPrefix` into one lazily opened object in `underlying`, while
// forwarding all other keys directly to `underlying`.
//
// Sequential `getStream()` calls over packed entries share a parked cursor
// reader so reading dozens or hundreds of entries in order issues a single
// underlying `getStream()` without leaking single-file vs packed-file layout
// to callers.
export class PackFileStore implements FileStore {
  private readonly underlying: FileStore;
  private readonly allocatePackFileKey: () => Promise<string>;
  private readonly virtualKeyPrefix: string;

  private readonly index = new Map<string, PackEntry>();
  private phase: 'writing' | 'readable' | 'closed' = 'writing';
  private packWriter: PackWriteStream | null = null;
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

  private async ensurePackWriter(): Promise<PackWriteStream> {
    if (this.packWriter !== null) return this.packWriter;
    const key = await this.allocatePackFileKey();
    this.packKey = key;
    this.packWriter = openPackWriteStream(this.underlying, key);
    return this.packWriter;
  }

  getPackFileKey(): string | null {
    return this.packKey;
  }

  async put(key: string, body: Uint8Array): Promise<void> {
    if (!this.isVirtualKey(key)) {
      await this.underlying.put(key, body);
      return;
    }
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
      const writer = await this.ensurePackWriter();
      const offset = this.bytesWritten;
      if (body.byteLength > 0) {
        await writer.write(body);
        this.bytesWritten += body.byteLength;
      }
      this.index.set(key, { offset, length: body.byteLength });
    } finally {
      this.writingSlice = false;
    }
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    if (!this.isVirtualKey(key)) {
      await this.underlying.putStream(key, body);
      return;
    }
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
    const reader = body.getReader();
    try {
      const writer = await this.ensurePackWriter();
      const startOffset = this.bytesWritten;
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
      this.index.set(key, { offset: startOffset, length: this.bytesWritten - startOffset });
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Preserve the causal upload or stream error.
      }
      throw error;
    } finally {
      reader.releaseLock();
      this.writingSlice = false;
    }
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

  async abort(reason?: unknown): Promise<void> {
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

  async close(): Promise<void> {
    await this.abort();
  }

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    if (!this.isVirtualKey(key)) {
      return range === undefined
        ? await this.underlying.get(key)
        : await this.underlying.get(key, range);
    }
    if (this.phase === 'writing') {
      throw new Error(`PackFileStore: cannot read virtual key before commit() (${key})`);
    }
    if (this.phase === 'closed' || this.packKey === null) return null;
    const entry = this.index.get(key);
    if (entry === undefined) return null;

    const resolved = resolveEntryRange(entry, range);
    if (resolved.length === 0) return new Uint8Array(0);
    return await this.underlying.get(this.packKey, resolved);
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    if (!this.isVirtualKey(key)) {
      return range === undefined
        ? await this.underlying.getStream(key)
        : await this.underlying.getStream(key, range);
    }
    if (this.phase === 'writing') {
      throw new Error(`PackFileStore: cannot read virtual key before commit() (${key})`);
    }
    if (this.phase === 'closed' || this.packKey === null) return null;
    const entry = this.index.get(key);
    if (entry === undefined) return null;

    const resolved = resolveEntryRange(entry, range);
    if (resolved.length === 0) {
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }

    const packKey = this.packKey;
    const targetOffset = resolved.offset;
    let remaining = resolved.length;
    let active: ActivePackReader | null = null;
    let cancelled = false;

    const acquireReader = async (): Promise<ActivePackReader | null> => {
      const parked = this.parked;
      if (parked !== null) {
        if (parked.cursor === targetOffset) {
          this.parked = null;
          return parked;
        }
        if (
          targetOffset > parked.cursor
          && targetOffset - parked.cursor <= PACK_SEQUENTIAL_SKIP_LIMIT_BYTES
        ) {
          this.parked = null;
          let toSkip = targetOffset - parked.cursor;
          while (toSkip > 0) {
            if (parked.carry !== null) {
              if (parked.carry.byteLength > toSkip) {
                parked.carry = parked.carry.subarray(toSkip);
                parked.cursor += toSkip;
                toSkip = 0;
              } else {
                const len = parked.carry.byteLength;
                parked.carry = null;
                parked.cursor += len;
                toSkip -= len;
              }
              continue;
            }
            const step = await parked.reader.read();
            if (cancelled) {
              await cancelReaderQuietly(parked.reader);
              return null;
            }
            if (step.done) {
              parked.reader.releaseLock();
              throw new Error(`PackFileStore: underlying pack object truncated while skipping (${packKey})`);
            }
            const chunk = step.value;
            if (chunk.byteLength === 0) continue;
            if (chunk.byteLength > toSkip) {
              parked.carry = chunk.subarray(toSkip);
              parked.cursor += toSkip;
              toSkip = 0;
            } else {
              parked.cursor += chunk.byteLength;
              toSkip -= chunk.byteLength;
            }
          }
          return parked;
        }
        this.parked = null;
        await cancelReaderQuietly(parked.reader);
      }

      if (this.phase !== 'readable') return null;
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
        return null;
      }
      if (stream === null) {
        throw new Error(`PackFileStore: underlying pack object missing: ${packKey}`);
      }
      return {
        reader: stream.getReader(),
        carry: null,
        cursor: targetOffset,
      };
    };

    return new ReadableStream<Uint8Array>({
      pull: async controller => {
        if (cancelled) return;
        try {
          if (active === null) {
            active = await acquireReader();
            if (cancelled) {
              if (active !== null) {
                const toCancel = active;
                active = null;
                await cancelReaderQuietly(toCancel.reader);
              }
              return;
            }
            if (active === null) {
              controller.close();
              return;
            }
          }

          for (;;) {
            let chunk: Uint8Array;
            if (active.carry !== null) {
              chunk = active.carry;
              active.carry = null;
            } else {
              const step = await active.reader.read();
              if (cancelled) {
                if (active !== null) {
                  const toCancel = active;
                  active = null;
                  await cancelReaderQuietly(toCancel.reader);
                }
                return;
              }
              if (step.done) {
                active.reader.releaseLock();
                active = null;
                throw new Error(`PackFileStore: underlying pack object truncated before expected end (${packKey})`);
              }
              if (step.value.byteLength === 0) continue;
              chunk = step.value;
            }

            const take = Math.min(chunk.byteLength, remaining);
            if (chunk.byteLength > take) {
              active.carry = chunk.subarray(take);
              chunk = chunk.subarray(0, take);
            }
            active.cursor += take;
            remaining -= take;
            controller.enqueue(chunk);
            if (remaining === 0) {
              const finished = active;
              active = null;
              await this.parkOrClose(finished);
              controller.close();
            }
            return;
          }
        } catch (error) {
          if (active !== null) {
            const toCancel = active;
            active = null;
            await cancelReaderQuietly(toCancel.reader, error);
          }
          if (!cancelled) throw error;
        }
      },
      cancel: async reason => {
        cancelled = true;
        if (active !== null) {
          const toCancel = active;
          active = null;
          await cancelReaderQuietly(toCancel.reader, reason);
        }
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
