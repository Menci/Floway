import {
  PLUGIN_KV_MAX_VALUE_BYTES,
  PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
  PLUGIN_STORAGE_MAX_LIST_LIMIT,
  type PluginFileEntry,
  type PluginFileMetadata,
  type PluginFilePutOptions,
  type PluginFileReadOptions,
  type PluginFileStore,
  type PluginFileStreamEntry,
  type PluginKvCompareAndSetOptions,
  type PluginKvConditionalWriteResult,
  type PluginKvEntry,
  type PluginKvIncrementOptions,
  type PluginKvStore,
  type PluginServerContext,
  type PluginStorageListOptions,
  type PluginStorageListPage,
  type PluginStorageTtlOptions,
} from '@floway-dev/gateway-plugins-shared';
import {
  getRepo,
  type PluginKvIncrementTtl,
  type PluginStorageListQuery,
  type StoredPluginFileEntry,
  type StoredPluginKvEntry,
} from '@floway-dev/gateway-repo';
import {
  getFileStore,
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
} from '@floway-dev/platform';

const utf8Encoder = new TextEncoder();

const assertStorageActive = (
  pluginId: string,
  surface: 'ctx.kv' | 'ctx.files',
  isActive: () => boolean,
): void => {
  if (!isActive()) {
    throw new Error(
      `Plugin "${pluginId}" cannot invoke ${surface} during setup(ctx) or dry-run preflight; capture ${surface} in setup(ctx) and call it inside runtime handlers instead.`,
    );
  }
};

const assertOptionsObject = (options: unknown, label: string): void => {
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw new TypeError(`${label} must be an object`);
  }
};

const assertStorageKey = (key: string, label = 'Plugin storage key'): void => {
  if (typeof key !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  if (key.length === 0) {
    throw new RangeError(`${label} must not be empty`);
  }
  if (key.length > PLUGIN_STORAGE_MAX_KEY_LENGTH) {
    throw new RangeError(`${label} exceeds maximum length of ${PLUGIN_STORAGE_MAX_KEY_LENGTH} characters`);
  }
  if (key.includes('\0')) {
    throw new RangeError(`${label} must not contain NUL characters`);
  }
};

const resolvePositiveTtlExpiresAt = (ttlMs: number, nowMs: number): number => {
  if (typeof ttlMs !== 'number') {
    throw new TypeError('Plugin storage ttlMs must be a finite positive integer');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(nowMs + ttlMs)) {
    throw new RangeError('Plugin storage ttlMs must be a finite positive integer');
  }
  return nowMs + ttlMs;
};

const resolveExpiresAt = (ttlMs: number | undefined, nowMs: number): number | null =>
  ttlMs === undefined ? null : resolvePositiveTtlExpiresAt(ttlMs, nowMs);

const resolveTtlOptions = (
  options: PluginStorageTtlOptions | undefined,
  nowMs: number,
): number | null => {
  assertOptionsObject(options, 'Plugin storage options');
  return resolveExpiresAt(options?.ttlMs, nowMs);
};

const resolveCompareAndSetExpiresAt = (
  options: PluginKvCompareAndSetOptions | undefined,
  nowMs: number,
): number | null | undefined => {
  assertOptionsObject(options, 'Plugin KV compareAndSet options');
  if (options === undefined || options.ttlMs === undefined) return undefined;
  if (options.ttlMs === null) return null;
  return resolvePositiveTtlExpiresAt(options.ttlMs, nowMs);
};

const resolveIncrementTtl = (
  options: PluginKvIncrementOptions | undefined,
  nowMs: number,
): PluginKvIncrementTtl | null => {
  assertOptionsObject(options, 'Plugin KV increment options');
  if (options === undefined) return null;
  const { ttlMs, ttlMode } = options;
  if (ttlMode !== undefined) {
    if (ttlMs === undefined) {
      throw new TypeError('Plugin KV increment ttlMode requires ttlMs');
    }
    if (ttlMode !== 'reset' && ttlMode !== 'create-only') {
      throw new TypeError('Plugin KV increment ttlMode must be "reset" or "create-only"');
    }
  }
  if (ttlMs === undefined) return null;
  return {
    expiresAt: resolvePositiveTtlExpiresAt(ttlMs, nowMs),
    mode: ttlMode ?? 'reset',
  };
};

const validateListOptions = (
  options: PluginStorageListOptions | undefined,
): PluginStorageListQuery => {
  assertOptionsObject(options, 'Plugin storage list options');
  if (options === undefined) {
    return { limit: PLUGIN_STORAGE_DEFAULT_LIST_LIMIT };
  }
  const result: { prefix?: string; cursor?: string; limit: number } = {
    limit: PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
  };
  if (options.prefix !== undefined) {
    if (typeof options.prefix !== 'string') {
      throw new TypeError('Plugin storage list prefix must be a string');
    }
    if (options.prefix.includes('\0')) {
      throw new RangeError('Plugin storage list prefix must not contain NUL characters');
    }
    if (options.prefix.length > PLUGIN_STORAGE_MAX_KEY_LENGTH) {
      throw new RangeError(
        `Plugin storage list prefix exceeds maximum length of ${PLUGIN_STORAGE_MAX_KEY_LENGTH} characters`,
      );
    }
    result.prefix = options.prefix;
  }
  if (options.cursor !== undefined) {
    assertStorageKey(options.cursor, 'Plugin storage list cursor');
    result.cursor = options.cursor;
  }
  if (options.limit !== undefined) {
    if (typeof options.limit !== 'number') {
      throw new TypeError('Plugin storage list limit must be a positive integer');
    }
    if (
      !Number.isSafeInteger(options.limit)
      || options.limit < 1
      || options.limit > PLUGIN_STORAGE_MAX_LIST_LIMIT
    ) {
      throw new RangeError(
        `Plugin storage list limit must be an integer between 1 and ${PLUGIN_STORAGE_MAX_LIST_LIMIT}`,
      );
    }
    result.limit = options.limit;
  }
  return result;
};

const resolveReadOptions = (
  options: PluginFileReadOptions | undefined,
): FileStoreByteRange | undefined => {
  assertOptionsObject(options, 'Plugin file read options');
  if (options?.range === undefined) return undefined;
  const range = options.range;
  if (typeof range !== 'object' || range === null || Array.isArray(range)) {
    throw new TypeError('Plugin file read range must be an object');
  }
  if (typeof range.offset !== 'number' || typeof range.length !== 'number') {
    throw new TypeError('Plugin file read range offset and length must be numbers');
  }
  return validateFileStoreByteRange({ offset: range.offset, length: range.length });
};

const serializeKvValue = (value: unknown): string => {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError('Plugin KV numeric value must be finite');
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError('Plugin KV value must be JSON-serializable');
  }
  // Every UTF-16 code unit encodes to 1..3 UTF-8 bytes, so skip TextEncoder
  // on typical small payloads while rejecting guaranteed-oversized strings
  // before allocating an encoded buffer.
  if (
    encoded.length > PLUGIN_KV_MAX_VALUE_BYTES
    || (
      encoded.length * 3 > PLUGIN_KV_MAX_VALUE_BYTES
      && utf8Encoder.encode(encoded).byteLength > PLUGIN_KV_MAX_VALUE_BYTES
    )
  ) {
    throw new RangeError(
      `Plugin KV serialized value exceeds maximum size of ${PLUGIN_KV_MAX_VALUE_BYTES} UTF-8 bytes`,
    );
  }
  return encoded;
};

const parseKvEntry = <T>(pluginId: string, entry: StoredPluginKvEntry): PluginKvEntry<T> => {
  let value: T;
  try {
    value = JSON.parse(entry.valueJson) as T;
  } catch (cause) {
    throw new Error(
      `Stored plugin KV entry is malformed JSON for plugin "${pluginId}" key "${entry.key}"`,
      { cause },
    );
  }
  return {
    key: entry.key,
    value,
    version: entry.version,
    expiresAt: entry.expiresAt,
    updatedAt: entry.updatedAt,
  };
};

const toFileMetadata = (entry: StoredPluginFileEntry): PluginFileMetadata => ({
  key: entry.key,
  contentType: entry.contentType,
  sizeBytes: entry.sizeBytes,
  expiresAt: entry.expiresAt,
  updatedAt: entry.updatedAt,
});

const encodeFileData = (data: Uint8Array | string): Uint8Array => {
  if (typeof data === 'string') return utf8Encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  throw new TypeError('Plugin file storage data must be a Uint8Array or string');
};

const resolveContentType = (
  defaultContentType: string,
  contentType: string | undefined,
): string => {
  if (contentType === undefined) return defaultContentType;
  if (typeof contentType !== 'string' || contentType.trim().length === 0) {
    throw new TypeError('Plugin file storage contentType must be a non-empty string');
  }
  return contentType.trim();
};

const cleanupUncommittedBlob = async (fileStore: FileStore, storageKey: string): Promise<void> => {
  try {
    await fileStore.deleteKeys([storageKey]);
  } catch (cleanupError) {
    console.error(
      `[plugins] failed to clean up uncommitted plugin file "${storageKey}":`,
      cleanupError,
    );
  }
};

// Every write allocates a fresh UUID key so concurrent overwrites, failed puts,
// deletes, and expiration sweeps never race on a shared blob path.
const pluginFileStorageKey = (pluginId: string): string =>
  `plugins-data/${pluginId}/${crypto.randomUUID()}`;

const commitPluginFile = async (
  pluginId: string,
  key: string,
  contentType: string,
  ttlMs: number | undefined,
  writeBlob: (fileStore: FileStore, storageKey: string) => Promise<number>,
): Promise<PluginFileMetadata> => {
  const storageKey = pluginFileStorageKey(pluginId);
  const repo = getRepo();
  const fileStore = getFileStore();
  try {
    const sizeBytes = await writeBlob(fileStore, storageKey);
    const nowMs = Date.now();
    const expiresAt = resolveExpiresAt(ttlMs, nowMs);
    await repo.pluginStorage.filePut(pluginId, {
      key,
      storageKey,
      contentType,
      sizeBytes,
      expiresAt,
      updatedAt: nowMs,
    });
    return {
      key,
      contentType,
      sizeBytes,
      expiresAt,
      updatedAt: nowMs,
    };
  } catch (error) {
    await cleanupUncommittedBlob(fileStore, storageKey);
    throw error;
  }
};

// Resolve `getRepo()` on every invocation so handles captured in `setup(ctx)`
// read the latest initialized D1 binding across Cloudflare Workers invocations.
const createPluginKvStore = (
  pluginId: string,
  isActive: () => boolean,
): PluginKvStore => ({
  async get<T = unknown>(key: string): Promise<PluginKvEntry<T> | null> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const entry = await getRepo().pluginStorage.kvGet(pluginId, key, Date.now());
    return entry ? parseKvEntry<T>(pluginId, entry) : null;
  },

  async set(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<number> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
    return await getRepo().pluginStorage.kvSet(pluginId, key, valueJson, expiresAt, nowMs);
  },

  async setIfAbsent(
    key: string,
    value: unknown,
    options?: PluginStorageTtlOptions,
  ): Promise<PluginKvConditionalWriteResult> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
    return await getRepo().pluginStorage.kvSetIfAbsent(pluginId, key, valueJson, expiresAt, nowMs);
  },

  async compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: PluginKvCompareAndSetOptions,
  ): Promise<PluginKvConditionalWriteResult> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    if (typeof expectedVersion !== 'number') {
      throw new TypeError('Plugin KV expectedVersion must be a positive integer');
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new RangeError('Plugin KV expectedVersion must be a positive integer');
    }
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveCompareAndSetExpiresAt(options, nowMs);
    return await getRepo().pluginStorage.kvCompareAndSet(
      pluginId,
      key,
      expectedVersion,
      valueJson,
      expiresAt,
      nowMs,
    );
  },

  async increment(
    key: string,
    delta = 1,
    options?: PluginKvIncrementOptions,
  ): Promise<number> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    if (typeof delta !== 'number') {
      throw new TypeError('Plugin KV increment delta must be a finite number');
    }
    if (!Number.isFinite(delta)) {
      throw new RangeError('Plugin KV increment delta must be a finite number');
    }
    const nowMs = Date.now();
    const ttl = resolveIncrementTtl(options, nowMs);
    return await getRepo().pluginStorage.kvIncrement(pluginId, key, delta, ttl, nowMs);
  },

  async delete(key: string): Promise<boolean> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    return await getRepo().pluginStorage.kvDelete(pluginId, key, Date.now());
  },

  async list<T = unknown>(
    options?: PluginStorageListOptions,
  ): Promise<PluginStorageListPage<PluginKvEntry<T>>> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    const validated = validateListOptions(options);
    const page = await getRepo().pluginStorage.kvList(pluginId, validated, Date.now());
    return {
      items: page.items.map(entry => parseKvEntry<T>(pluginId, entry)),
      nextCursor: page.nextCursor,
    };
  },
});

// Resolve `getRepo()` (and `getFileStore()` for blob I/O) on every invocation
// so handles captured in `setup(ctx)` read the latest initialized D1 and R2
// bindings across Cloudflare Workers invocations.
const createPluginFileStore = (
  pluginId: string,
  isActive: () => boolean,
): PluginFileStore => {
  const readBlob = async <TBlob>(
    key: string,
    options: PluginFileReadOptions | undefined,
    read: (fileStore: FileStore, storageKey: string, range?: FileStoreByteRange) => Promise<TBlob | null>,
  ): Promise<{ readonly metadata: PluginFileMetadata; readonly blob: TBlob } | null> => {
    assertStorageActive(pluginId, 'ctx.files', isActive);
    assertStorageKey(key);
    const range = resolveReadOptions(options);
    const repo = getRepo();
    const fileStore = getFileStore();
    const stored = await repo.pluginStorage.fileGet(pluginId, key, Date.now());
    if (stored === null) return null;
    const blob = await read(fileStore, stored.storageKey, range);
    return blob === null ? null : { metadata: toFileMetadata(stored), blob };
  };

  const preparePut = (
    key: string,
    defaultContentType: string,
    options: PluginFilePutOptions | undefined,
  ): { readonly contentType: string; readonly ttlMs: number | undefined } => {
    assertOptionsObject(options, 'Plugin file put options');
    const contentType = resolveContentType(defaultContentType, options?.contentType);
    const ttlMs = options?.ttlMs;
    // Validate ttlMs upfront before consuming input or allocating a blob.
    resolveExpiresAt(ttlMs, Date.now());
    void key;
    return { contentType, ttlMs };
  };

  return {
    async get(key: string, options?: PluginFileReadOptions): Promise<PluginFileEntry | null> {
      const hit = await readBlob(key, options, (fs, sk, range) => (range !== undefined ? fs.get(sk, range) : fs.get(sk)));
      return hit === null ? null : { ...hit.metadata, data: hit.blob };
    },

    async getStream(key: string, options?: PluginFileReadOptions): Promise<PluginFileStreamEntry | null> {
      const hit = await readBlob(key, options, (fs, sk, range) => (range !== undefined ? fs.getStream(sk, range) : fs.getStream(sk)));
      return hit === null ? null : { ...hit.metadata, body: hit.blob };
    },

    async head(key: string): Promise<PluginFileMetadata | null> {
      assertStorageActive(pluginId, 'ctx.files', isActive);
      assertStorageKey(key);
      const stored = await getRepo().pluginStorage.fileGet(pluginId, key, Date.now());
      return stored ? toFileMetadata(stored) : null;
    },

    async put(key: string, data: Uint8Array | string, options?: PluginFilePutOptions): Promise<PluginFileMetadata> {
      assertStorageActive(pluginId, 'ctx.files', isActive);
      assertStorageKey(key);
      const body = encodeFileData(data);
      const { contentType, ttlMs } = preparePut(
        key,
        typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream',
        options,
      );
      return await commitPluginFile(pluginId, key, contentType, ttlMs, async (fileStore, storageKey) => {
        await fileStore.put(storageKey, body);
        return body.byteLength;
      });
    },

    async putStream(
      key: string,
      body: ReadableStream<Uint8Array>,
      options?: PluginFilePutOptions,
    ): Promise<PluginFileMetadata> {
      assertStorageActive(pluginId, 'ctx.files', isActive);
      assertStorageKey(key);
      if (!(body instanceof ReadableStream)) {
        throw new TypeError('Plugin file storage body must be a ReadableStream');
      }
      const { contentType, ttlMs } = preparePut(key, 'application/octet-stream', options);

      let sizeBytes = 0;
      const countedStream = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(
        {
          transform(chunk, controller) {
            if (!(chunk instanceof Uint8Array)) {
              throw new TypeError('Plugin file storage stream must yield Uint8Array chunks');
            }
            sizeBytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
        },
        { highWaterMark: 1 },
        { highWaterMark: 0 },
      ));

      return await commitPluginFile(pluginId, key, contentType, ttlMs, async (fileStore, storageKey) => {
        try {
          await fileStore.putStream(storageKey, countedStream);
        } catch (error) {
          await countedStream.cancel(error).catch(() => {});
          throw error;
        }
        return sizeBytes;
      });
    },

    async delete(key: string): Promise<boolean> {
      assertStorageActive(pluginId, 'ctx.files', isActive);
      assertStorageKey(key);
      const repo = getRepo();
      const fileStore = getFileStore();
      const result = await repo.pluginStorage.fileDelete(pluginId, key, Date.now());
      if (result.storageKey !== null) {
        await fileStore.deleteKeys([result.storageKey]);
      }
      return result.deleted;
    },

    async list(options?: PluginStorageListOptions): Promise<PluginStorageListPage<PluginFileMetadata>> {
      assertStorageActive(pluginId, 'ctx.files', isActive);
      const page = await getRepo().pluginStorage.fileList(pluginId, validateListOptions(options), Date.now());
      return { items: page.items.map(toFileMetadata), nextCursor: page.nextCursor };
    },
  };
};

const alwaysActive = (): boolean => true;

export const createPluginStorage = (
  pluginId: string,
): Pick<PluginServerContext, 'kv' | 'files'> => ({
  kv: createPluginKvStore(pluginId, alwaysActive),
  files: createPluginFileStore(pluginId, alwaysActive),
});

// Gates storage handles behind an activation latch so `setup(ctx)` can capture
// `ctx.kv` / `ctx.files` into closures while rejecting any I/O during dry-run
// preflight or before live activation succeeds.
export const createSetupGatedPluginStorage = (pluginId: string): {
  readonly storage: Pick<PluginServerContext, 'kv' | 'files'>;
  readonly activate: () => void;
} => {
  let active = false;
  const isActive = () => active;
  return {
    storage: {
      kv: createPluginKvStore(pluginId, isActive),
      files: createPluginFileStore(pluginId, isActive),
    },
    activate: () => {
      active = true;
    },
  };
};
