import { test } from 'vitest';

import { ollamaControlPlaneRegistration } from '../src/index.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { MOCKED_FETCH_EGRESS, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import type { SerializedUpstreamRecordBase } from '@floway-dev/upstream-control-plane';
import { createVendorControlPlaneRouteTestApp } from '@floway-dev/upstream-control-plane/testing';

type JsonObject = Record<string, any>;

const timestamp = '2026-04-29T00:00:00.000Z';

const buildOllamaRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_ollama_manual',
  kind: 'ollama',
  name: 'Ollama Cloud',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: timestamp,
  updatedAt: timestamp,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: MOCKED_FETCH_EGRESS,
  modelPrefix: null,
  hue: 210,
  config: { baseUrl: 'https://ollama.com', apiKey: 'key', cloudUsage: true },
  state: null,
  ...overrides,
});

const serializeBase = (record: UpstreamRecord): SerializedUpstreamRecordBase => ({
  id: record.id,
  name: record.name,
  enabled: record.enabled,
  usage_refresh_interval_minutes: record.usageRefreshIntervalMinutes,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  option_overrides: record.optionOverrides,
  option_defaults: ollamaControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const fullUpstreamActionError = async (subject: { isAdmin: boolean }, upstreamId: string) => {
  if (upstreamId === '') {
    return subject.isAdmin ? null : { status: 403 as const, error: 'Creating upstream credentials requires administrator privileges' };
  }
  const existing = await getRepo().upstreams.getById(upstreamId);
  if (existing === null) return { status: 404 as const, error: 'Upstream not found' };
  return subject.isAdmin ? null : { status: 403 as const, error: 'Full upstream access required' };
};

test('manual Ollama usage refresh commits activity and current balance together', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const record = buildOllamaRecord();
  await saveUpstreamForTest(repo.upstreams, record);
  const app = createVendorControlPlaneRouteTestApp(ollamaControlPlaneRegistration, { fullUpstreamActionError });
  const envelope = ollamaControlPlaneRegistration.serializeFull(serializeBase(record), record, []);

  const paths: string[] = [];
  await withMockedFetch(request => {
    const path = new URL(request.url).pathname;
    paths.push(path);
    if (path === '/api/usage') {
      return jsonResponse({
        range: '7d',
        scope: 'self',
        from: '2026-10-04T00:00:00Z',
        until: '2026-10-11T04:00:00Z',
        totals: { request_count: 15, usage_usd: 3.5 },
      });
    }
    if (path === '/api/balance') {
      return jsonResponse({
        included: { balance_usd: 42, allowance_usd: 60, period: { from: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' } },
        purchased: { balance_usd: 25 },
      });
    }
    if (path === '/api/me') return jsonResponse({ name: 'Tester', email: 'test@example.com', plan: 'pro' });
    throw new Error(`Unexpected Ollama request ${path}`);
  }, async () => {
    const response = await app.request('/api/upstreams/ollama/usage', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-floway-session': adminSession,
      },
      body: JSON.stringify({ record: envelope }),
    });
    assertEquals(response.status, 200);
    const body = await response.json() as JsonObject;
    assertEquals(body.observation.data.usage.totals.usage_usd, 3.5);
    assertEquals(body.observation.data.balance.purchased.balance_usd, 25);
    const state = (await repo.upstreams.getById(record.id))!.state as JsonObject;
    assertEquals(state.usageProbe.observation.data.usage.totals.usage_usd, 3.5);
    assertEquals(state.usageProbe.observation.data.balance.included.balance_usd, 42);
  });

  assertEquals(paths.toSorted(), ['/api/balance', '/api/me', '/api/usage']);
});
