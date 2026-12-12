import type { DumpBroker } from '../src/broker.ts';
import type { DumpStore } from '../src/store-contract.ts';
import type { DumpMetadata, DumpRecordId, StoredDumpRecord } from '@floway-dev/gateway-contracts';

export * from './test-fixtures.ts';

export const createNoopDumpStore = (): DumpStore => ({
  async prepareRequestBody(body) {
    return { encoding: 'identity', bytes: body, decodedByteLength: body.byteLength };
  },
  async put(): Promise<void> { /* noop */ },
  async list(): Promise<DumpMetadata[]> { return []; },
  async get(_keyId: string, _id: DumpRecordId): Promise<StoredDumpRecord | null> { return null; },
  async deleteExpiredBatch(): Promise<number> { return 0; },
  async findOldestCreatedAt(): Promise<number | null> { return null; },
});

export const createNoopDumpBroker = (): DumpBroker => ({
  async publish(): Promise<void> { /* noop */ },
  async closeChannel(): Promise<void> { /* noop */ },
  subscribe(): AsyncIterable<DumpMetadata> { return (async function*() {})(); },
});
