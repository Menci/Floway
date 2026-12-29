import { expect, test } from 'vitest';

import { ollamaMetrics, resolveUpstreamMetricDisplay } from '../src/upstream-metrics.ts';
import { LEGACY_BALANCE, USAGE_TOTALS, accountUsage } from './usage-fixture.ts';

test('credit balances and period consumption retain distinct money gauges', () => {
  const metrics = ollamaMetrics(accountUsage());
  expect(metrics).toEqual([
    { name: 'balance.usd', labels: { source: 'included' }, value: 18 },
    { name: 'allowance.usd', labels: { source: 'included' }, value: 60 },
    { name: 'balance.usd', labels: { source: 'purchased' }, value: 25 },
    { name: 'activity.cost_usd', labels: { range: '7d' }, value: 3.25 },
  ]);
  expect(metrics.map(metric => resolveUpstreamMetricDisplay(metric, { quotaDisplay: 'remaining' })?.resetAt)).toEqual([
    { name: 'allowance.usd', labels: { source: 'included' } }, undefined, undefined, undefined,
  ]);
});

test('legacy plans retain percentage gauges and omit monetary usage when not supplied', () => {
  const metrics = ollamaMetrics({ balance: LEGACY_BALANCE, usage: { ...USAGE_TOTALS, totals: { request_count: 15 } } });
  expect(metrics).toEqual([
    { name: 'quota.remaining_percent', labels: { window: 'session' }, value: 75 },
    { name: 'quota.remaining_percent', labels: { window: 'weekly' }, value: 60 },
    { name: 'balance.usd', labels: { source: 'purchased' }, value: 25 },
  ]);
  expect(metrics.map(metric => resolveUpstreamMetricDisplay(metric, { quotaDisplay: 'used' })?.resetAt)).toEqual([100, 100, undefined]);
});
