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

let fileStore: FileStore | null = null;

export const initFileStore = (store: FileStore): void => {
  fileStore = store;
};

export const getFileStore = (): FileStore => {
  if (!fileStore) throw new Error('FileStore not initialized - call initFileStore() first');
  return fileStore;
};
