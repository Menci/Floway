import { afterEach, expect, test, vi } from 'vitest';

import { dashboardFixedBucketFrames, dashboardFixedRangeQuery, dashboardInterval, dashboardRangeIsCurrent, parseDashboardRange, sameDashboardRange, serializeDashboardRange, type DashboardResetRange } from '../../../src/components/monitoring/dashboard-time';
import { upstreamMetricsInterval } from '../../../src/components/upstream-metrics/data';
import { calendarDate } from '@floway-dev/web-lib';

afterEach(() => vi.unstubAllEnvs());

test('reset ranges retain exact metric timestamps and assign the reset hour to the new cycle', () => {
  const now = Date.UTC(2026, 2, 10, 15, 3);
  const reset = Date.UTC(2026, 2, 10, 14, 18);
  const past: DashboardResetRange = {
    kind: 'reset-cycle', upstreamId: 'seat', metric: { name: 'quota.remaining', labels: { window: '5h' } },
    start: Date.UTC(2026, 2, 10, 9, 18), end: reset,
  };
  const current = { ...past, start: reset, end: null };
  for (const range of [past, current]) {
    const search = new URLSearchParams();
    serializeDashboardRange(search, range);
    expect(parseDashboardRange(search)).toEqual(range);
    expect(dashboardRangeIsCurrent(range, now)).toBe(range === current);
    expect(upstreamMetricsInterval(range, now)).toEqual({ start: range.start, end: range.end ?? now });
  }
  expect(sameDashboardRange(past, { ...past, upstreamId: 'another' })).toBe(false);
  expect(dashboardFixedRangeQuery(past, now)).toEqual({ start: '2026-03-10T09', end: '2026-03-10T14', bucket: 'hour' });
  expect(dashboardFixedRangeQuery(current, now)).toEqual({ start: '2026-03-10T14', end: '2026-03-10T16', bucket: 'hour' });
});

test('fixed day grids retain the selected local date range across a clock change', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const range = { start: '2026-03-01', end: '2026-03-30' };
  expect(dashboardFixedRangeQuery(range, 0)).toEqual({
    start: '2026-03-01T05',
    end: '2026-03-31T04',
    bucket: 'day',
  });
  const frames = dashboardFixedBucketFrames(range, 0);
  expect(frames).toHaveLength(30);
  expect(frames[8]!.key).toBe('2026-03-09T05');
  expect(calendarDate(frames[8]!.date)).toBe('2026-03-09');
  expect(frames.at(-1)!.end - frames.at(-1)!.start).toBe(23 * 3_600_000);
});

test('custom fixed aggregation adapts to inclusive calendar-day density and stays within 48 buckets', () => {
  vi.stubEnv('TZ', 'UTC');
  const range = (days: number) => ({ start: '2026-01-01', end: calendarDate(new Date(2026, 0, days)) });
  expect(dashboardFixedRangeQuery(range(1), 0).bucket).toBe('hour');
  expect(dashboardFixedRangeQuery(range(3), 0).bucket).toBe('2h');
  expect(dashboardFixedRangeQuery(range(7), 0).bucket).toBe('4h');
  expect(dashboardFixedRangeQuery(range(9), 0).bucket).toBe('6h');
  expect(dashboardFixedRangeQuery(range(14), 0).bucket).toBe('8h');
  expect(dashboardFixedRangeQuery(range(17), 0).bucket).toBe('12h');
  expect(dashboardFixedRangeQuery(range(30), 0).bucket).toBe('day');
  expect(dashboardFixedRangeQuery(range(49), 0).bucket).toBe('2d');
  expect(dashboardFixedRangeQuery(range(96), 0).bucket).toBe('2d');
  expect(dashboardFixedRangeQuery(range(97), 0).bucket).toBe('3d');
  expect(dashboardFixedRangeQuery(range(180), 0).bucket).toBe('4d');
  expect(dashboardFixedRangeQuery(range(365), 0).bucket).toBe('8d');
  for (const days of [1, 2, 3, 4, 5, 8, 9, 12, 13, 16, 17, 24, 25, 48, 49, 96, 97, 180, 365, 20_000]) {
    const r = range(days);
    const interval = dashboardInterval(r, 0);
    const frames = dashboardFixedBucketFrames(r, 0);
    expect(frames.length).toBeLessThanOrEqual(48);
    expect(frames[0]?.start).toBe(interval.start);
    expect(frames.at(-1)?.end).toBe(interval.end);
  }
});
