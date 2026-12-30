import { createOpenAIResponsesContentHasher } from '../src/openai-responses/hash.ts';
import {
  prepareStoredOpenAIResponsesPayload as prepareStoredOpenAIResponsesPayloadWithHasher,
  type PreparedStoredOpenAIResponsesPayload,
} from '../src/openai-responses/payload.ts';
import type { ProxyDialBackoffPolicy, StoredOpenAIResponsesItemPayload } from '../src/types.ts';
import type { FileStore } from '@floway-dev/platform';

export { InMemoryRepo } from './memory.ts';
export * from './models-cache-fixture.ts';
export * from './performance-overview-oracle.ts';
export * from './recording-sql.ts';
export * from './monitoring-overview-oracle.ts';
export * from './test-sqlite.ts';
export { saveUpstreamForTest } from './upstreams.ts';
export * from './usage-metrics.ts';
export { BLOB_SPILL_THRESHOLD_BYTES } from '../src/openai-responses/payload.ts';
export type { GroupWithMembers } from '../src/types.ts';
export { decodeUpstreamConfig, decodeUpstreamManualModel } from '../src/upstreams/codecs.ts';

export const TEST_PROXY_DIAL_BACKOFF_POLICY: ProxyDialBackoffPolicy = {
  initialDelaySeconds: 60,
  maxDelaySeconds: 3600,
};

export const prepareStoredOpenAIResponsesPayload = async (
  id: string,
  apiKeyId: string,
  payload: StoredOpenAIResponsesItemPayload,
  serverSecret: string,
  sourceFileStore?: FileStore,
): Promise<PreparedStoredOpenAIResponsesPayload> =>
  await prepareStoredOpenAIResponsesPayloadWithHasher(
    id,
    apiKeyId,
    payload,
    createOpenAIResponsesContentHasher(serverSecret),
    sourceFileStore,
  );
