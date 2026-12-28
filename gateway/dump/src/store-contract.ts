import type {
  DumpBlobBody,
  DumpMetadata,
  DumpRecordId,
  DumpRequestBody,
  DumpWriteRecord,
} from '@floway-dev/gateway-contracts';

// Per-API-key request dump storage contract: metadata in SQL, bodies in the
// FileStore. Large bodies spill through a per-request DumpSpillSession while
// the request is in flight; reads stream the dashboard's wire JSON straight
// from the stored files.

export const DEFAULT_DUMP_SPILL_THRESHOLD_BYTES = 512 * 1024;

export interface DumpBodyWriter<TBody> {
  write(chunk: Uint8Array): Promise<void>;
  finish(): Promise<TBody>;
  abort(reason?: unknown): Promise<void>;
}

export interface DumpSpillSession {
  createRequestWriter(contentType: string): DumpBodyWriter<DumpRequestBody>;
  createBlobWriter(contentType: string): DumpBodyWriter<DumpBlobBody>;
  captureRequestBytes(bytes: Uint8Array, contentType: string): Promise<DumpRequestBody>;
  captureBlobBytes(bytes: Uint8Array, contentType: string): Promise<DumpBlobBody>;
  captureBlobStream(stream: ReadableStream<Uint8Array>, contentType: string): Promise<DumpBlobBody>;
  discard(): Promise<void>;
}

export interface DumpListOptions {
  before?: DumpRecordId;
  q?: string | undefined;
  failures?: boolean;
  limit: number;
}

export interface DumpStore {
  createSession(keyId: string, recordId: DumpRecordId, startedAt: number): DumpSpillSession;

  // Write body files BEFORE the metadata row so a partial failure leaves
  // orphan files (sweep-collectable), not orphan rows (broken records).
  put(keyId: string, record: DumpWriteRecord): Promise<void>;

  // Newest-first, paginated by ULID cursor. Reads enforce the API key's
  // current rolling retention even before queued physical deletion runs.
  list(keyId: string, opts: DumpListOptions): Promise<DumpMetadata[]>;

  // The `DumpRecord` JSON served to the dashboard, produced in bounded slices
  // so a record never has to fit in memory. Null when the record is not
  // retained.
  openWireStream(keyId: string, recordId: DumpRecordId): Promise<ReadableStream<Uint8Array> | null>;

  deleteExpiredBatch(keyId: string, now: number, limit: number): Promise<number>;
  findOldestCreatedAt(keyId: string): Promise<number | null>;
}
