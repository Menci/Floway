import { expect, test } from 'vitest';

import { kimiCodeMetrics, resolveUpstreamMetricDisplay } from '../src/upstream-metrics.ts';
import { readKimiCodeUsage } from '../src/usage.ts';

interface KimiCodeUsageData {
  [field: string]: unknown;
  usages: Record<string, unknown>;
}

const RESET = '2026-11-20T00:00:00Z';
const WEEKLY_RESET = '2026-11-25T00:00:00Z';

const FIVE_HOUR_LIMITS = [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', remaining: '75', resetTime: RESET } }];
const WEEKLY_COUNTER = { limit: '100', used: '50', remaining: '50', resetTime: WEEKLY_RESET };

const monthlyUsage = (): KimiCodeUsageData => ({
  limits: FIVE_HOUR_LIMITS,
  usages: {
    limit_5h: { used_ratio: 0.25, reset_time: RESET },
    limit_month_total: { used_ratio: '0.5', reset_time: RESET },
    limit_month_code: { used_ratio: 0.2, reset_time: RESET },
  },
});

const weeklyUsage = (): KimiCodeUsageData => ({
  usage: WEEKLY_COUNTER,
  limits: FIVE_HOUR_LIMITS,
  usages: {
    limit_5h: { used_ratio: 0.25, reset_time: RESET },
    limit_7d: { used_ratio: '0.5', reset_time: WEEKLY_RESET },
  },
});

test('reads five-hour and monthly windows with their Code share', () => {
  expect(readKimiCodeUsage(monthlyUsage())).toEqual({
    windows: [{ id: 'five_hour', usedRatio: 0.25, resetsAt: RESET }, { id: 'monthly', usedRatio: 0.5, resetsAt: RESET }],
    monthlyCodeUsedRatio: 0.2,
  });
});

test('reads five-hour and weekly windows', () => {
  expect(readKimiCodeUsage(weeklyUsage())).toEqual({
    windows: [{ id: 'five_hour', usedRatio: 0.25, resetsAt: RESET }, { id: 'weekly', usedRatio: 0.5, resetsAt: WEEKLY_RESET }],
    monthlyCodeUsedRatio: null,
  });
});

// Top-level `usage` is the weekly counter summary, which the backend can serve
// alongside monthly ratio pools that omit `usages.limit_7d` (or serialize it as
// null), so its presence never selects the set of ratio windows.
// https://github.com/MoonshotAI/kimi-code/issues/4116
test.each([undefined, null])('reads monthly pools served alongside top-level usage counters when limit_7d is %s', limit7d => {
  const body = monthlyUsage();
  body.usage = WEEKLY_COUNTER;
  body.booster_wallet = { balance: { amount: '10000000000', unit: 'UNIT_CURRENCY' }, monthlyUsed: { currency: 'CNY', priceInCents: '0' } };
  if (limit7d !== undefined) body.usages.limit_7d = limit7d;

  expect(readKimiCodeUsage(body)).toEqual({
    windows: [{ id: 'five_hour', usedRatio: 0.25, resetsAt: RESET }, { id: 'monthly', usedRatio: 0.5, resetsAt: RESET }],
    monthlyCodeUsedRatio: 0.2,
  });
  expect(kimiCodeMetrics(body)).toEqual([
    { name: 'quota.used_percent', labels: { window: 'five_hour' }, value: 25 },
    { name: 'quota.used_percent', labels: { window: 'monthly' }, value: 50 },
  ]);
});

// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/packages/account/test/managed-usage.test.ts#L74-L110
test.each([
  {
    name: 'only the five-hour pool',
    body: { goods_version: 2, usages: { limit_5h: { used_ratio: 0.3, reset_time: RESET } } },
    expected: { windows: [{ id: 'five_hour', usedRatio: 0.3, resetsAt: RESET }], monthlyCodeUsedRatio: null },
  },
  {
    name: 'all three quota windows at once',
    body: {
      goods_version: 2,
      usages: {
        limit_5h: { used_ratio: 0.3, reset_time: RESET },
        limit_7d: { used_ratio: 0.2, reset_time: WEEKLY_RESET },
        limit_month_total: { used_ratio: 0.4, reset_time: '2026-12-01T00:00:00Z' },
        limit_month_code: { used_ratio: 0.25, reset_time: '2026-12-01T00:00:00Z' },
      },
    },
    expected: {
      windows: [
        { id: 'five_hour', usedRatio: 0.3, resetsAt: RESET },
        { id: 'weekly', usedRatio: 0.2, resetsAt: WEEKLY_RESET },
        { id: 'monthly', usedRatio: 0.4, resetsAt: '2026-12-01T00:00:00Z' },
      ],
      monthlyCodeUsedRatio: 0.25,
    },
  },
  {
    // https://github.com/MoonshotAI/kimi-code/issues/3908
    name: 'five-hour and monthly total without a monthly Code share',
    body: {
      limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', used: '100', resetTime: RESET } }],
      usages: {
        limit_5h: { used_ratio: 0, reset_time: RESET },
        limit_month_total: { used_ratio: 0.0306, reset_time: '2026-10-19T00:00:00Z' },
      },
    },
    expected: {
      windows: [{ id: 'five_hour', usedRatio: 0, resetsAt: RESET }, { id: 'monthly', usedRatio: 0.0306, resetsAt: '2026-10-19T00:00:00Z' }],
      monthlyCodeUsedRatio: null,
    },
  },
  {
    name: 'an empty usages map',
    body: { usages: {} },
    expected: { windows: [], monthlyCodeUsedRatio: null },
  },
])('reads $name without inventing omitted pools', ({ body, expected }) => {
  expect(readKimiCodeUsage(body)).toEqual(expected);
});

test('reports the monthly Code share only alongside a monthly window', () => {
  expect(readKimiCodeUsage({ usages: { limit_month_code: { used_ratio: 0.25, reset_time: RESET } } })).toEqual({
    windows: [],
    monthlyCodeUsedRatio: null,
  });
});

test('quota violations throw instead of publishing made-up readings', () => {
  for (const bad of ['', 'abc', -0.1, Number.NaN, undefined]) {
    const body = monthlyUsage();
    body.usages.limit_5h = { used_ratio: bad, reset_time: RESET };
    expect(() => readKimiCodeUsage(body)).toThrow();
  }
  for (const resetTime of ['not-a-date', undefined]) {
    const body = monthlyUsage();
    body.usages.limit_5h = { used_ratio: 0.25, reset_time: resetTime };
    expect(() => readKimiCodeUsage(body)).toThrow(TypeError);
  }
  const nonObjectEntry = monthlyUsage();
  nonObjectEntry.usages.limit_5h = 'half';
  expect(() => readKimiCodeUsage(nonObjectEntry)).toThrow(TypeError);

  const badCodeShare = monthlyUsage();
  badCodeShare.usages.limit_month_code = { used_ratio: -0.1, reset_time: RESET };
  expect(() => readKimiCodeUsage(badCodeShare)).toThrow(RangeError);

  const badWeekly = weeklyUsage();
  badWeekly.usages.limit_7d = { used_ratio: -0.2, reset_time: WEEKLY_RESET };
  expect(() => readKimiCodeUsage(badWeekly)).toThrow(RangeError);

  expect(() => readKimiCodeUsage({})).toThrow(TypeError);
  expect(() => readKimiCodeUsage({ usages: null })).toThrow(TypeError);
});

test('metrics contain percentages of subscription quota with used and remaining displays', () => {
  const metrics = kimiCodeMetrics(monthlyUsage());
  expect(metrics).toEqual([
    { name: 'quota.used_percent', labels: { window: 'five_hour' }, value: 25 },
    { name: 'quota.used_percent', labels: { window: 'monthly' }, value: 50 },
  ]);
  const used = resolveUpstreamMetricDisplay(metrics[0], { quotaDisplay: 'used' })!;
  const remaining = resolveUpstreamMetricDisplay(metrics[0], { quotaDisplay: 'remaining' })!;
  expect(used.unit).toBe('percent');
  expect(used.windowSeconds).toBe(18_000);
  expect(remaining.resetAt).toBe(0);
  expect(used.toDisplayValue(25)).toBe(25);
  expect(remaining.toDisplayValue(25)).toBe(75);
  expect(resolveUpstreamMetricDisplay({ name: 'balance.usd', labels: {} }, { quotaDisplay: 'used' })).toBeNull();
});
