export interface FileStorePutStreamOptions {
  readonly contentLength?: number;
}

export interface FileStore {
  put(key: string, body: Uint8Array): Promise<void>;
  putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    options?: FileStorePutStreamOptions,
  ): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  getStream(key: string): Promise<ReadableStream<Uint8Array> | null>;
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
