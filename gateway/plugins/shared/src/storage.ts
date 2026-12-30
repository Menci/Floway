import type { PluginBaseContext } from './host-import.ts';

export interface PluginStorageTtlOptions {
  /** Positive integer lifetime in milliseconds from the write timestamp. */
  readonly ttlMs?: number;
}

export interface PluginStorageListOptions {
  readonly prefix?: string;
  readonly limit?: number;
}

export interface PluginKvEntry<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly version: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export type PluginKvConditionalWriteResult =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false };

export interface PluginKvStore {
  get<T = unknown>(key: string): Promise<PluginKvEntry<T> | null>;
  set(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<number>;
  setIfAbsent(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<PluginKvConditionalWriteResult>;
  compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: PluginStorageTtlOptions,
  ): Promise<PluginKvConditionalWriteResult>;
  increment(key: string, delta?: number, options?: PluginStorageTtlOptions): Promise<number>;
  delete(key: string): Promise<boolean>;
  list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginKvEntry<T>[]>;
}

export interface PluginFilePutOptions extends PluginStorageTtlOptions {
  readonly contentType?: string;
}

export interface PluginFileMetadata {
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export interface PluginFileEntry extends PluginFileMetadata {
  readonly data: Uint8Array;
}

export interface PluginFileStore {
  get(key: string): Promise<PluginFileEntry | null>;
  head(key: string): Promise<PluginFileMetadata | null>;
  put(key: string, data: Uint8Array | string, options?: PluginFilePutOptions): Promise<PluginFileMetadata>;
  delete(key: string): Promise<boolean>;
  list(options?: PluginStorageListOptions): Promise<PluginFileMetadata[]>;
}

export interface PluginServerContext extends PluginBaseContext {
  readonly kv: PluginKvStore;
  readonly files: PluginFileStore;
}
