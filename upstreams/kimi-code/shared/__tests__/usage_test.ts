import { expect, test } from 'vitest';

import { kimiCodeMetrics, resolveUpstreamMetricDisplay } from '../src/upstream-metrics.ts';
import { readKimiCodeUsage } from '../src/usage.ts';

interface KimiCodeUsageData {
  [field: string]: unknown;
  usages: Record<string, { used_ratio: number | string; reset_time: string }>;
}

const RESET = '2026-11-20T00:00:00Z';
const usage = (legacy = false): KimiCodeUsageData => ({
  limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', remaining: '75', resetTime: RESET } }],
  usages: legacy
    ? { limit_5h: { used_ratio: 0.25, reset_time: RESET }, limit_7d: { used_ratio: '0.5', reset_time: RESET } }
    : { limit_5h: { used_ratio: 0.25, reset_time: RESET }, limit_month_total: { used_ratio: '0.5', reset_time: RESET }, limit_month_code: { used_ratio: 0.2, reset_time: RESET } },
  ...(legacy ? { usage: { limit: '100', used: '50', remaining: '50', resetTime: RESET }, booster_wallet: { balance: { amount: '10000000000', unit: 'UNIT_CURRENCY' }, monthlyUsed: { currency: 'CNY', priceInCents: '0' } } } : {}),
});

test('new subscriptions expose five-hour and monthly quota with a Code contribution', () => {
  expect(readKimiCodeUsage(usage())).toEqual({
    windows: [{ id: 'five_hour', usedRatio: 0.25, resetsAt: RESET }, { id: 'monthly', usedRatio: 0.5, resetsAt: RESET }],
    monthlyCodeUsedRatio: 0.2,
  });
});

test('quota violations throw instead of publishing made-up readings', () => {
  for (const bad of ['', -0.1]) {
    const body = usage();
    body.usages.limit_5h.used_ratio = bad as number;
    expect(() => readKimiCodeUsage(body)).toThrow();
  }
  const body = usage();
  body.usages.limit_5h.reset_time = 'not-a-date';
  expect(() => readKimiCodeUsage(body)).toThrow(TypeError);
  delete body.usages.limit_5h;
  expect(() => readKimiCodeUsage(body)).toThrow();
});

test('metrics contain percentages of subscription quota with used and remaining displays', () => {
  const metrics = kimiCodeMetrics(usage());
  expect(metrics).toEqual([
    { name: 'quota.used_percent', labels: { window: 'five_hour' }, value: 25 },
    { name: 'quota.used_percent', labels: { window: 'monthly' }, value: 50 },
  ]);
  const used = resolveUpstreamMetricDisplay(metrics[0], { quotaDisplay: 'used' })!;
  const remaining = resolveUpstreamMetricDisplay(metrics[0], { quotaDisplay: 'remaining' })!;
  expect(used.unit).toBe('percent');
  expect(used.windowSeconds).toBe(18_000);
  expect(used.toDisplayValue(25)).toBe(25);
  expect(remaining.toDisplayValue(25)).toBe(75);
  expect(remaining.resetThreshold).toEqual({ direction: 'used', full: 0 });
  expect(resolveUpstreamMetricDisplay({ name: 'balance.usd', labels: {} }, { quotaDisplay: 'used' })).toBeNull();
});
