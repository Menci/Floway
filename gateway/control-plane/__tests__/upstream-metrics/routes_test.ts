import { expect, it } from 'vitest';

import { buildMockUpstreamRecord, requestApp, setupAppTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';

it('scopes upstream subscription history to Upstream.View and validates query intervals', async () => {
  const { repo, apiKey } = await setupAppTest();
  const headers = { 'x-api-key': apiKey.key };
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: 'historical', sortOrder: 0 }));
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers })).status).toBe(404);
  const metric = { name: 'used', labels: { ['__proto__']: 'daily' } };
  const series = () => requestApp('/api/upstream-metrics/series?upstream_id=historical&before=180000', { headers });
  const resets = (options: Record<string, unknown> = {}) => requestApp('/api/upstream-metrics/resets', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ upstream_id: 'historical', metric, full: 0, before: 3_060_000, ...options }),
  });
  expect(await (await series()).json()).toEqual({ kind: null, records: [] });
  expect((await resets()).status).toBe(404);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId: 'historical' },
    sortOrder: 0,
    values: { 'Upstream.View': true },
  });
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers })).status).toBe(200);
  for (let i = 1; i <= 50; i++) await repo.upstreamMetrics.record({ upstreamId: 'historical', ...metric, timestamp: i * 60_000, value: i % 2 });
  expect(await (await series()).json()).toMatchObject({ kind: 'custom', records: [{ ...metric, timestamp: 120_000 }] });
  const page = await (await resets()).json();
  expect(page.hasMore).toBe(true);
  expect(await (await resets({ before: page.starts.at(-1) })).json()).toEqual({ starts: [120_000], hasMore: false });
  expect((await (await resets({ view: 'cycle' })).json()).starts).toEqual([3_000_000]);
  expect((await (await resets({ view: 'cycle', from: 120_000 })).json()).starts).toEqual([120_000, 240_000]);
  await repo.upstreams.delete('historical');
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers })).status).toBe(404);
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: 'historical', sortOrder: 0 }));
  const user = await repo.users.getById(apiKey.userId);
  await repo.users.save({ ...user!, isAdmin: true });
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=-86400000&end=0&step=60000', { headers })).status).toBe(200);
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=60000&end=0&step=60000', { headers })).status).toBe(400);
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=abc&end=60000&step=60000', { headers })).status).toBe(400);
  for (const step of ['', '&step=0', '&step=-60000', '&step=1.5']) {
    expect((await requestApp(`/api/upstream-metrics?upstream_id=historical&start=0&end=60000${step}`, { headers })).status).toBe(400);
  }
  await repo.upstreamMetrics.record({ upstreamId: 'historical', name: 'quota.remaining', labels: { quota: 'premium_interactions' }, timestamp: 10_000, value: 25 });
  await repo.upstreamMetrics.record({ upstreamId: 'other', name: 'quota.remaining', labels: { quota: 'premium_interactions' }, timestamp: 40_000, value: 50 });
  const response = await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers });
  expect(response.status).toBe(200);
  expect((await response.clone().json()).records).toHaveLength(1);
  expect(await response.json()).toMatchObject({ start: 0, end: 60_000, step: 60_000, records: [{ upstreamId: 'historical', name: 'quota.remaining', labels: { quota: 'premium_interactions' }, timestamp: 10_000, value: 25 }] });
});
