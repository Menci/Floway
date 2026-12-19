import { expect, it } from 'vitest';

import { buildMockUpstreamRecord, requestApp, setupAppTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';

it('scopes upstream subscription history to Upstream.View and validates query intervals', async () => {
  const { repo, apiKey } = await setupAppTest();
  const headers = { 'x-api-key': apiKey.key };
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({ id: 'historical', sortOrder: 0 }));
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers })).status).toBe(404);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId: 'historical' },
    sortOrder: 0,
    values: { 'Upstream.View': true },
  });
  expect((await requestApp('/api/upstream-metrics?upstream_id=historical&start=0&end=60000&step=60000', { headers })).status).toBe(200);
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

it('keeps all metric labels and checks view access for reset history and individual cycles', async () => {
  const { repo, upstream, apiKey } = await setupAppTest();
  const upstreamId = upstream.id;
  const headers = { 'x-api-key': apiKey.key };
  const metric = { name: 'used', labels: { ['__proto__']: 'daily' } };
  const series = () => requestApp(`/api/upstream-metrics/series?upstream_id=${upstreamId}&before=180000`, { headers });
  const resets = (options: Record<string, unknown> = {}) => requestApp('/api/upstream-metrics/resets', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ upstream_id: upstreamId, kind: upstream.kind, metric, before: 180_000, full: 0, ...options }),
  });
  expect(await (await series()).json()).toEqual({ kind: null, records: [] });
  expect((await resets()).status).toBe(404);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId }, scope: { kind: 'upstream', upstreamId },
    sortOrder: 0, values: { 'Upstream.View': true },
  });
  const minute = 60_000;
  for (let i = 0; i <= 50; i++) await repo.upstreamMetrics.record({ upstreamId, ...metric, timestamp: i * minute, value: i % 2 });
  expect(await (await series()).json()).toMatchObject({ kind: upstream.kind, records: [{ ...metric, timestamp: 2 * minute }] });
  expect((await (await resets()).json()).starts).toEqual([2 * minute]);
  const before = 51 * minute;
  const page = await (await resets({ before })).json();
  expect(page.hasMore).toBe(true);
  expect(page.starts.at(-1)).toBe(4 * minute);
  expect(await (await resets({ before: page.starts.at(-1) })).json()).toEqual({ starts: [2 * minute], hasMore: false });
  expect((await (await resets({ before, view: 'cycle' })).json()).starts).toEqual([50 * minute]);
  expect((await (await resets({ before, view: 'cycle', from: 2 * minute })).json()).starts).toEqual([2 * minute, 4 * minute]);
  expect((await (await resets({ kind: 'other' })).json()).starts).toEqual([]);
  expect((await resets({ full: { name: 'cap', labels: { nested: {} } } })).status).toBe(400);
});
