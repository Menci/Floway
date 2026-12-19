import { expect, it } from 'vitest';

import { requestApp, setupAppTest, testUpstreamRegistry } from '../test-utils/app.ts';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';

const minute = 60_000;
const balance = { name: 'balance', labels: { window: 'daily' } };
const allowance = { name: 'allowance', labels: balance.labels };
const metric = upstreamMetricIdentityKey(balance);

it('limits cycle discovery to Upstream.View and returns only the observed boundaries for a selected cycle', async ({ onTestFinished }) => {
  const { repo, apiKey, upstream } = await setupAppTest();
  const upstreamId = upstream.id;
  const headers = { 'x-api-key': apiKey.key };
  const get = (query: Record<string, string>) => {
    const search = new URLSearchParams({ upstream_id: upstreamId, before: String(60 * minute), ...query });
    return requestApp(`/api/upstream-reset-cycles?${search}`, { headers });
  };
  const registration = testUpstreamRegistry.get(upstream.kind);
  testUpstreamRegistry.setPluginOverlay('cycles', [{
    ...registration,
    runtime: {
      ...registration.runtime,
      resolveMetricDisplay: identity => identity.name !== balance.name ? null : {
        name: 'Daily', labelKey: null, windowSeconds: 86_400, unit: 'count', axisPriority: 0, emptyValue: null, form: 'line',
        resetThreshold: { direction: 'remaining', full: allowance },
        toDisplayValue: value => value,
      },
    },
  }]);
  onTestFinished(() => { testUpstreamRegistry.clearPluginOverlay('cycles'); });
  const unavailable = { upstreamId, supported: false, metrics: [] };
  expect(await (await get({ view: 'history' })).json()).toEqual(unavailable);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: apiKey.userId },
    scope: { kind: 'upstream', upstreamId },
    sortOrder: 0,
    values: { 'Upstream.View': true },
  });
  const available = { upstreamId, supported: true, metrics: [] };
  expect(await (await get({ view: 'availability' })).json()).toEqual(available);

  const starts = [];
  for (let index = 0; index < 26; index++) {
    const start = (2 * index + 1) * minute;
    starts.unshift(start);
    for (const [timestamp, value] of [[start - minute, 25], [start, 200]] as const) {
      await repo.upstreamMetrics.record({ upstreamId, ...balance, timestamp, value });
      await repo.upstreamMetrics.record({ upstreamId, ...allowance, timestamp, value: 200 });
    }
  }
  const display = { name: 'Daily', labelKey: null, windowSeconds: 86_400 };
  expect(await (await get({ view: 'history' })).json()).toEqual({
    ...available, metrics: [{ identity: balance, display, starts: starts.slice(0, 24), hasMore: true }],
  });
  expect(await (await get({ view: 'history', cycle_metric: metric, before: String(starts[23]) })).json()).toEqual({
    ...available, metrics: [{ identity: balance, display, starts: starts.slice(24) }],
  });
  expect(await (await get({ view: 'history', cycle_metric: metric, after: String(starts[24]) })).json()).toEqual({
    ...available, metrics: [{ identity: balance, display, starts: starts.slice(0, 24) }],
  });
  const selected = { cycle_metric: metric, cycle_start: String(starts[1]) };
  expect(await (await get(selected)).json()).toEqual({ ...available, cycle: { start: starts[1], end: starts[0] } });
  expect(await (await get({ ...selected, current: '1' })).json()).toEqual({ ...available, cycle: { start: starts[0], end: null } });
  expect(await (await get({ ...selected, cycle_start: '1' })).json()).toEqual(available);
  expect((await get({ cycle_metric: 'invalid' })).status).toBe(400);
  expect((await get({ cycle_start: '1' })).status).toBe(400);
  expect((await get({ view: 'history', cycle_metric: metric, after: String(60 * minute) })).status).toBe(400);
  testUpstreamRegistry.clearPluginOverlay('cycles');
  expect(await (await get({ view: 'availability' })).json()).toEqual(unavailable);
});
