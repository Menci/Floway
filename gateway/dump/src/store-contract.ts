import type { DumpMetadata, DumpRecordId, DumpWriteRecord, PreparedDumpRequestBody } from '@floway-dev/gateway-contracts';

// Per-API-key request dump storage contract: metadata in SQL, bodies in the
// FileStore. Request bytes are prepared before the terminal write; reads
// stream the dashboard's wire JSON straight from the stored files.

export interface DumpListOptions {
  before?: DumpRecordId;
  q?: string | undefined;
  failures?: boolean;
  limit: number;
}

export interface DumpStore {
  // Starts body preparation while the request is in flight. Implementations
  // may return identity bytes, but persistent stores compress here so the
  // accumulator can release the original request buffer before terminal IO.
  prepareRequestBody(body: Uint8Array): Promise<PreparedDumpRequestBody>;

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
