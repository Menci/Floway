import { responsesContentHasherFor, type GatewayAuth } from '../pipelines/common/index.ts';
import { defaultOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { SPILLED_FILE_STAGE_GRACE_MS, type Repo } from '@floway-dev/gateway-repo';
import type { WebSocketMessage } from '@floway-dev/http';
import {
  createJsonSpillStreamParser,
  type JsonSpillStreamParser,
} from '@floway-dev/json';
import type { ExternalBlobEncoding, JsonSpillSchema } from '@floway-dev/json-shared';
import {
  getRuntimeKind,
  PackFileStore,
  sha256Hex,
  type FileStore,
  type FileStoreByteRange,
} from '@floway-dev/platform';

// Body gate keeps smaller bodies on in-memory `parseJSONWithRawNumbers()` with
// zero storage I/O; leaf threshold targets large embedded media/attachments while
// keeping ordinary text and tool outputs inline. Every spilled leaf in one
// request streams sequentially into a single pack object so multi-blob payloads
// incur one staging row and one storage object write.
export const INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES = 128 * 1024;
const INBOUND_JSON_PACK_FILE_ROOT = 'inbound-json-packs/v1/';
const INBOUND_JSON_PACK_VIRTUAL_ROOT = `${INBOUND_JSON_PACK_FILE_ROOT}virtual/`;
const MESSAGE_UTF8_CHUNK_BYTES = 64 * 1024;
const DEFAULT_PACK_LEASE_RENEW_INTERVAL_MS = Math.floor(SPILLED_FILE_STAGE_GRACE_MS / 2);

const textEncoder = new TextEncoder();

export const isInboundJsonOffloadEnabled = async (repo: Repo): Promise<boolean> => {
  const settings = await repo.siteSettings.get();
  return settings.offloadLargeRequestFields ?? defaultOffloadLargeRequestFields(getRuntimeKind());
};

export const webSocketMessageUtf8ReachesThreshold = (
  message: WebSocketMessage,
  thresholdBytes: number,
): boolean => {
  if (message.kind === 'binary') return message.bytes.byteLength >= thresholdBytes;
  const text = message.text;
  if (text.length >= thresholdBytes) return true;
  if (text.length * 3 < thresholdBytes) return false;

  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes >= thresholdBytes) return true;
  }
  return false;
};

// Streams a WebSocket message as owned UTF-8 chunks without allocating a single
// full-message `Uint8Array` copy. Owned slices guarantee downstream consumers
// (such as inline dump buffers) never alias a reused scratch buffer. Returning
// `false` from `onChunk` stops iteration early.
export const forEachWebSocketMessageUtf8Chunk = async (
  message: WebSocketMessage,
  onChunk: (chunk: Uint8Array) => Promise<boolean | void> | boolean | void,
  chunkBytes: number = MESSAGE_UTF8_CHUNK_BYTES,
): Promise<number> => {
  if (message.kind === 'binary') {
    const bytes = message.bytes;
    let totalBytes = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes));
      totalBytes += slice.byteLength;
      if ((await onChunk(slice)) === false) return totalBytes;
    }
    return totalBytes;
  }

  const text = message.text;
  if (text.length === 0) return 0;

  const scratch = new Uint8Array(Math.min(chunkBytes, text.length * 3));
  let offset = 0;
  let totalBytes = 0;
  while (offset < text.length) {
    let sliceEnd = Math.min(text.length, offset + scratch.byteLength);
    if (sliceEnd < text.length) {
      const lastUnit = text.charCodeAt(sliceEnd - 1);
      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) sliceEnd -= 1;
    }
    const slice = offset === 0 && sliceEnd === text.length ? text : text.slice(offset, sliceEnd);
    const { read, written } = textEncoder.encodeInto(slice, scratch);
    offset += read;
    if (written === 0) continue;
    totalBytes += written;
    if ((await onChunk(scratch.slice(0, written))) === false) return totalBytes;
  }
  return totalBytes;
};

export class InboundJsonOffloadSession {
  readonly packId = crypto.randomUUID();
  readonly virtualPrefix: string;
  private sequence = 0;
  readonly fileStore: PackFileStore;

  constructor(
    private readonly apiKeyId: string,
    private readonly repo: Repo,
    private readonly underlyingFileStore: FileStore,
  ) {
    this.virtualPrefix = `${INBOUND_JSON_PACK_VIRTUAL_ROOT}${this.packId}/`;
    this.fileStore = new PackFileStore({
      underlying: underlyingFileStore,
      virtualKeyPrefix: this.virtualPrefix,
      allocatePackFileKey: () => this.allocatePackFileKey(),
    });
  }

  private async allocatePackFileKey(): Promise<string> {
    const apiKeyHash = await sha256Hex(textEncoder.encode(this.apiKeyId));
    const fileKey = `${INBOUND_JSON_PACK_FILE_ROOT}${apiKeyHash}/${this.packId}.pack`;
    await this.repo.spilledFiles.stageInboundPack(
      fileKey,
      this.apiKeyId,
      this.packId,
      Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
    );
    return fileKey;
  }

  getPackFileKey(): string | null {
    return this.fileStore.getPackFileKey();
  }

  allocateVirtualKey(encoding: ExternalBlobEncoding): string {
    const seq = this.sequence;
    this.sequence += 1;
    const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
    return `${this.virtualPrefix}${seq}.${ext}`;
  }

  async commit(): Promise<boolean> {
    return (await this.fileStore.commit()) !== null;
  }

  async discard(reason?: unknown): Promise<void> {
    try {
      await this.fileStore.close(reason);
      const packKey = this.fileStore.getPackFileKey();
      if (packKey === null) return;
      const token = crypto.randomUUID();
      const claimed = await this.repo.spilledFiles.claimStagedInboundPack(
        token,
        packKey,
        Date.now(),
      );
      if (!claimed) return;
      await this.underlyingFileStore.deleteKeys([packKey]);
      await this.repo.spilledFiles.acknowledge(token);
    } catch (error) {
      console.error('[inbound-offload] staged discard failed:', error);
    }
  }
}

export const createInboundJsonSpillParser = (options: {
  readonly session: InboundJsonOffloadSession;
  readonly spillSchema: JsonSpillSchema;
  readonly auth: GatewayAuth;
  readonly signal: AbortSignal;
}): JsonSpillStreamParser => createJsonSpillStreamParser({
  fileStore: options.session.fileStore,
  allocateFileKey: encoding => options.session.allocateVirtualKey(encoding),
  spillSchema: options.spillSchema,
  createTextHasher: () => responsesContentHasherFor(options.auth).createBlobTextHasher(),
  thresholdBytes: INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES,
  signal: options.signal,
});

const packIdFromVirtualKey = (key: string): string | null => {
  if (!key.startsWith(INBOUND_JSON_PACK_VIRTUAL_ROOT)) return null;
  const slashIndex = key.indexOf('/', INBOUND_JSON_PACK_VIRTUAL_ROOT.length);
  if (slashIndex === -1) return null;
  return key.slice(INBOUND_JSON_PACK_VIRTUAL_ROOT.length, slashIndex);
};

// Connection-scoped overlay routing virtual keys from every retained turn pack
// to its owning `PackFileStore`, forwarding all other keys to `underlying`.
// Keeps staged `spilled_files` leases renewed while packs stay live across
// long-lived WebSocket connections, and deletes packs once unreferenced.
export class ConnectionInboundPackPool {
  private readonly packs = new Map<string, InboundJsonOffloadSession>();
  private readonly retiring = new Set<string>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private readonly leaseRenewIntervalMs: number;
  readonly fileStore: FileStore;

  constructor(private readonly options: {
    readonly repo: Repo;
    readonly underlyingFileStore: FileStore;
    readonly leaseRenewIntervalMs?: number;
  }) {
    this.leaseRenewIntervalMs = options.leaseRenewIntervalMs ?? DEFAULT_PACK_LEASE_RENEW_INTERVAL_MS;
    const resolveTarget = (key: string): FileStore | null => {
      const packId = packIdFromVirtualKey(key);
      if (packId === null) return options.underlyingFileStore;
      return this.packs.get(packId)?.fileStore ?? null;
    };
    this.fileStore = {
      put: async (key, body) => {
        const target = resolveTarget(key);
        if (target === null) throw new Error(`ConnectionInboundPackPool: unknown pack key (${key})`);
        await target.put(key, body);
      },
      putStream: async (key, body) => {
        const target = resolveTarget(key);
        if (target === null) throw new Error(`ConnectionInboundPackPool: unknown pack key (${key})`);
        await target.putStream(key, body);
      },
      get: async (key, range?: FileStoreByteRange) => {
        const target = resolveTarget(key);
        if (target === null) return null;
        return range === undefined ? await target.get(key) : await target.get(key, range);
      },
      getStream: async (key, range?: FileStoreByteRange) => {
        const target = resolveTarget(key);
        if (target === null) return null;
        return range === undefined ? await target.getStream(key) : await target.getStream(key, range);
      },
      deleteKeys: async keys => {
        const passThrough: string[] = [];
        for (const key of keys) {
          const packId = packIdFromVirtualKey(key);
          if (packId === null) {
            passThrough.push(key);
          } else {
            const session = this.packs.get(packId);
            if (session !== undefined) await session.fileStore.deleteKeys([key]);
          }
        }
        if (passThrough.length > 0) {
          await options.underlyingFileStore.deleteKeys(passThrough);
        }
      },
    };
  }

  get size(): number {
    return this.packs.size;
  }

  register(session: InboundJsonOffloadSession): void {
    this.packs.set(session.packId, session);
    this.ensureLeaseTimer();
  }

  collectUnreferencedPackIds(retainedBlobKeys: ReadonlySet<string>): string[] {
    if (this.packs.size === 0) return [];
    const keepPackIds = new Set<string>();
    for (const key of retainedBlobKeys) {
      const packId = packIdFromVirtualKey(key);
      if (packId !== null) keepPackIds.add(packId);
    }
    const toRetire: string[] = [];
    for (const packId of this.packs.keys()) {
      if (keepPackIds.has(packId) || this.retiring.has(packId)) continue;
      this.retiring.add(packId);
      toRetire.push(packId);
    }
    return toRetire;
  }

  async discardPacks(packIds: readonly string[], reason?: unknown): Promise<void> {
    const sessions: InboundJsonOffloadSession[] = [];
    for (const packId of packIds) {
      this.retiring.delete(packId);
      const session = this.packs.get(packId);
      if (session === undefined) continue;
      this.packs.delete(packId);
      sessions.push(session);
    }
    if (this.packs.size === 0) this.clearLeaseTimer();
    if (sessions.length === 0) return;
    await Promise.allSettled(sessions.map(session => session.discard(reason)));
  }

  async discardAll(reason?: unknown): Promise<void> {
    this.clearLeaseTimer();
    const sessions = [...this.packs.values()];
    this.packs.clear();
    this.retiring.clear();
    if (sessions.length === 0) return;
    await Promise.allSettled(sessions.map(session => session.discard(reason)));
  }

  private ensureLeaseTimer(): void {
    if (this.leaseTimer !== null) return;
    this.leaseTimer = setInterval(() => {
      void this.renewActiveLeases();
    }, this.leaseRenewIntervalMs);
  }

  private clearLeaseTimer(): void {
    if (this.leaseTimer === null) return;
    clearInterval(this.leaseTimer);
    this.leaseTimer = null;
  }

  private async renewActiveLeases(): Promise<void> {
    const activeKeys: string[] = [];
    for (const [packId, session] of this.packs) {
      if (this.retiring.has(packId)) continue;
      const packKey = session.getPackFileKey();
      if (packKey !== null) activeKeys.push(packKey);
    }
    if (activeKeys.length === 0) return;
    try {
      await this.options.repo.spilledFiles.renewStagedInboundPacks(
        activeKeys,
        Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
      );
    } catch (error) {
      console.error('[inbound-offload] ws pack lease renewal failed:', error);
    }
  }
}
