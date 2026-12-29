export interface FileStoreByteRange {
  readonly offset: number;
  readonly length: number;
}

export const validateFileStoreByteRange = (range: FileStoreByteRange): FileStoreByteRange => {
  if (!Number.isSafeInteger(range.offset) || range.offset < 0) {
    throw new RangeError(`FileStore: invalid byte range offset (${range.offset})`);
  }
  if (!Number.isSafeInteger(range.length) || range.length < 0) {
    throw new RangeError(`FileStore: invalid byte range length (${range.length})`);
  }
  if (!Number.isSafeInteger(range.offset + range.length)) {
    throw new RangeError(`FileStore: byte range exceeds safe integer bounds (${range.offset}+${range.length})`);
  }
  return range;
};

export interface FileStore {
  put(key: string, body: Uint8Array): Promise<void>;
  putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void>;
  get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null>;
  getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null>;
  deleteKeys(keys: readonly string[]): Promise<void>;
}

export interface FileStoreWriteStream {
  readonly fileKey: string;
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export const openFileStoreWriteStream = (
  fileStore: FileStore,
  fileKey: string,
): FileStoreWriteStream => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
    undefined,
    { highWaterMark: 1 },
    { highWaterMark: 0 },
  );
  const writer = writable.getWriter();

  const putPromise = fileStore.putStream(fileKey, readable).catch(error => {
    // Unblock any pending `writer.write()` if a FileStore rejected before
    // reading or cancelling `readable`.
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

let fileStore: FileStore | null = null;

export const initFileStore = (store: FileStore): void => {
  fileStore = store;
};

export const getFileStore = (): FileStore => {
  if (!fileStore) throw new Error('FileStore not initialized - call initFileStore() first');
  return fileStore;
};
