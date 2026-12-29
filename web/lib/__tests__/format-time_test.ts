import { describe, expect, it } from 'vitest';

import {
  adaptiveTime,
  adaptiveTimeParts,
  formatDate,
  formatDateParts,
  relativeTime,
  shortDate,
  shortDateRange,
} from '../src/format-time';

const INSTANT_EPOCH = Date.parse('2024-01-15T12:00:00.000Z');

describe('relative timestamps', () => {
  const at = (deltaSeconds: number) => relativeTime(INSTANT_EPOCH + deltaSeconds * 1000, 'en', { now: INSTANT_EPOCH });

  it('promotes a unit only once the distance reaches it', () => {
    expect(at(0)).toBe('now');
    expect(at(-59)).toBe('59 seconds ago');
    expect(at(-60)).toBe('1 minute ago');
    expect(at(-3_599)).toBe('60 minutes ago');
    expect(at(-3_600)).toBe('1 hour ago');
    expect(at(-86_399)).toBe('24 hours ago');
    expect(at(-86_400)).toBe('yesterday');
  });

  it('gives up past thirty days in either direction', () => {
    expect(at(-2_591_999)).toBe('30 days ago');
    expect(at(-2_592_000)).toBeNull();
    expect(at(2_591_999)).toBe('in 30 days');
    expect(at(2_592_000)).toBeNull();
  });
});

describe('adaptive timestamps', () => {
  it('clamps slightly future timestamps to now under direction past and formats future under direction any', () => {
    const slightlyAhead = INSTANT_EPOCH + 15_000;
    expect(adaptiveTimeParts(slightlyAhead, 'en', { now: INSTANT_EPOCH })).toEqual({ text: 'now', isRelative: true });
    expect(adaptiveTimeParts(slightlyAhead, 'en', { now: INSTANT_EPOCH, direction: 'any' })).toEqual({
      text: 'in 15 seconds',
      isRelative: true,
    });
  });

  it('switches from relative phrasing to shortDate once 30 days have elapsed', () => {
    const recent = INSTANT_EPOCH - 7_200_000;
    const old = INSTANT_EPOCH - 40 * 86_400_000;
    expect(adaptiveTime(recent, 'en', { now: INSTANT_EPOCH })).toBe('2 hours ago');
    expect(adaptiveTimeParts(old, 'en', { now: INSTANT_EPOCH })).toEqual({
      text: shortDate(old, 'en'),
      isRelative: false,
    });
    expect(adaptiveTimeParts(INSTANT_EPOCH + 40 * 86_400_000, 'en', { now: INSTANT_EPOCH, direction: 'any' })).toEqual({
      text: shortDate(INSTANT_EPOCH + 40 * 86_400_000, 'en'),
      isRelative: false,
    });
  });

  it('formats calendar windows via shortDateRange', () => {
    const from = '2026-01-01T00:00:00.000Z';
    const until = '2026-02-01T00:00:00.000Z';
    expect(shortDateRange(from, until, 'en')).toEqual({
      from: shortDate(from, 'en'),
      until: shortDate(until, 'en'),
    });
  });
});

const calendarDay = new Date(2026, 9, 10, 8, 30);

it('spaces Chinese range parts and preserves English date punctuation', () => {
  const formatter = new Intl.DateTimeFormat('zh-Hans', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const label = formatDateParts(formatter.formatRangeToParts(calendarDay, new Date(2026, 9, 10, 9, 30)));
  expect(label).not.toMatch(/\d[年月日]|[年月日]\d/);
  expect(label).toContain('08:30');
  expect(label).toContain('09:30');
  expect(formatDate(calendarDay, 'en', { year: 'numeric', month: 'short', day: 'numeric' })).toBe('Oct 10, 2026');
});
