import { test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { tokenUsageMetrics } from '@floway-dev/gateway-repo/testing';
import { assertEquals } from '@floway-dev/test-utils';

const displayQuantity = (record: { metrics: Array<{ metric: string; quantity: string }> }, tokenCategory: string) =>
  record.metrics.find(row => row.metric === `${tokenCategory}_tokens`)?.quantity;

const seedUsage = async (
  repo: import('@floway-dev/gateway-repo/testing').InMemoryRepo,
  keyId: string,
  hour: string,
  model: string,
  requests: number,
) => {
  await repo.usage.set({
    keyId,
    model,
    upstream: 'up_test',
    hour,
    pricingSelector: {},
    requests,
    metrics: tokenUsageMetrics({ input: 100, output: 50 }, null),
  });
};

test('/api/token-usage all-by-user attributes soft-deleted keys to their original owner', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  // Token-usage row attributed to apiKey, then soft-delete the key. The
  // by-user aggregator must still resolve the row to apiKey.userId rather
  // than the synthetic userId 0 it falls back to when key→user lookup misses.
  await seedUsage(repo, apiKey.id, '2026-04-30T10', 'gpt-5', 3);
  await repo.apiKeys.softDelete(apiKey.id);

  const response = await requestApp(
    '/api/token-usage?start=2026-04-30T00&end=2026-05-01T00&view=all-by-user',
    { headers: { 'x-floway-session': adminSession } },
  );

  assertEquals(response.status, 200);
  const body = await response.json();
  // Records is the array. Filter to the row with model gpt-5; userId must be apiKey.userId.
  const rows = body.map((r: { userId: number; model: string; requests: number }) =>
    [r.userId, r.model, r.requests]).sort();
  assertEquals(rows, [[apiKey.userId, 'gpt-5', 3]]);
});

test('/api/token-usage scopes to the actor\'s keys when called with an API key', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({
    id: 'key_other',
    userId: 1,
    name: 'Other key',
    key: 'raw_other_key',
    serverSecret: '00'.repeat(32),
    createdAt: '2026-03-15T00:00:00.000Z',
    upstreamIds: null,
    enabled: true,
    deletedAt: null,
    dumpRetentionSeconds: null,
  });
  await repo.usage.set({
    keyId: apiKey.id,
    model: 'claude-sonnet-4',
    upstream: null,
    hour: '2026-03-15T10',
    pricingSelector: {},
    requests: 2,
    metrics: tokenUsageMetrics({ input: 10, output: 5, input_cache_read: 4, input_cache_write: 1 }, null),
  });
  await repo.usage.set({
    keyId: 'key_other',
    model: 'gpt-5',
    upstream: null,
    hour: '2026-03-15T11',
    pricingSelector: {},
    requests: 1,
    metrics: tokenUsageMetrics({ input: 20, output: 8, input_cache_read: 6, input_cache_write: 2 }, null),
  });

  const response = await requestApp('/api/token-usage?start=2026-03-15T00&end=2026-03-16T00&view=self-by-key', {
    headers: { 'x-api-key': apiKey.key },
  });

  assertEquals(response.status, 200);
  const body = await response.json();
  // Non-admin actor sees only their own key's rows; the other user's row is excluded.
  assertEquals(body.length, 1);
  assertEquals(body[0].keyId, apiKey.id);
  assertEquals(body[0].keyName, 'Primary key');
  assertEquals('upstream' in body[0], false);
  assertEquals(displayQuantity(body[0], 'input_cache_read'), '4');
  assertEquals(displayQuantity(body[0], 'input_cache_write'), '1');
});

test('/api/token-usage self-by-key returns key metadata sorted by name', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, id: 'key_z', name: 'Zulu', key: 'raw_z', serverSecret: '11'.repeat(32), createdAt: '2026-01-01T00:00:00.000Z' });
  await repo.apiKeys.save({ ...apiKey, id: 'key_a', name: 'alpha', key: 'raw_a', serverSecret: '22'.repeat(32), createdAt: '2026-06-01T00:00:00.000Z' });
  await repo.apiKeys.save({ ...apiKey, id: 'key_2', name: 'Key-2', key: 'raw_2', serverSecret: '33'.repeat(32), createdAt: '2026-07-01T00:00:00.000Z' });
  await repo.apiKeys.save({ ...apiKey, id: 'key_10', name: 'key-10', key: 'raw_10', serverSecret: '44'.repeat(32), createdAt: '2026-02-01T00:00:00.000Z' });

  const response = await requestApp('/api/token-usage?start=2026-03-15T00&end=2026-03-16T00&view=self-by-key&include_key_metadata=1', {
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(response.status, 200);
  const body = (await response.json()) as { keys: Array<{ id: string; name: string }> };
  assertEquals(body.keys.map(k => k.name), ['alpha', 'Key-2', 'key-10', 'Primary key', 'Zulu']);
});
