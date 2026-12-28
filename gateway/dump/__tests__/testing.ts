import { createMemoryDumpSpillSession } from '../src/body-writer.ts';
import type { DumpBroker } from '../src/broker.ts';
import type { DumpStore } from '../src/store-contract.ts';
import type { DumpMetadata, DumpRecordId } from '@floway-dev/gateway-contracts';

export { createMemoryDumpSpillSession } from '../src/body-writer.ts';
export * from './test-fixtures.ts';

export const createNoopDumpStore = (): DumpStore => ({
  createSession() {
    return createMemoryDumpSpillSession();
  },
  async put(): Promise<void> { /* noop */ },
  async list(): Promise<DumpMetadata[]> { return []; },
  async openWireStream(_keyId: string, _id: DumpRecordId): Promise<ReadableStream<Uint8Array> | null> { return null; },
  async deleteExpiredBatch(): Promise<number> { return 0; },
  async findOldestCreatedAt(): Promise<number | null> { return null; },
});

export const createNoopDumpBroker = (): DumpBroker => ({
  async publish(): Promise<void> { /* noop */ },
  async closeChannel(): Promise<void> { /* noop */ },
  subscribe(): AsyncIterable<DumpMetadata> { return (async function*() {})(); },
});
