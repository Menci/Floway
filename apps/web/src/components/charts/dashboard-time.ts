import { calendarDate, nextCalendarDate, parseCalendarDate, validateCalendarRange, type CalendarDateRange } from '../../lib/calendar-date';
import { numericDateTime, numericTime } from '../../lib/format-time';
import {
  parseTelemetryHour,
  TELEMETRY_HOUR_MS,
  telemetryBucketHours,
  telemetryHourBucketSizes,
  telemetryHourKey,
  type TelemetryBucketGranularity,
} from '@floway-dev/protocols/browser';

export type DashboardPreset = 'today' | '7d' | '30d';
export type DashboardRange = DashboardPreset | CalendarDateRange;
export type DashboardGranularity = Exclude<TelemetryBucketGranularity, 'all' | 'week' | 'month' | 'year'>;

export interface DashboardBucketFrame {
  date: Date;
  key: string;
  start: number;
  end: number;
}

export interface ChartBucket extends DashboardBucketFrame { label: string }

const local4hStart = (date: Date) => {
  const aligned = new Date(date);
  aligned.setHours(aligned.getHours() - aligned.getHours() % 4, 0, 0, 0);
  return aligned;
};
const AUTO_BUCKET_TARGET = 48;
const AUTO_GRANULARITIES: DashboardGranularity[] = [...Object.keys(telemetryHourBucketSizes) as Array<keyof typeof telemetryHourBucketSizes>, 'day'];

export const validateDashboardInterval = (start: number, end: number): void => {
  telemetryHourKey(start);
  telemetryHourKey(end);
  if (start >= end) throw new RangeError('The end of a telemetry interval must be later than its start');
};

export const dashboardInterval = (range: DashboardRange, nowMs: number): { start: number; end: number } => {
  if (typeof range !== 'string') {
    validateCalendarRange(range);
    return {
      start: Math.ceil(parseCalendarDate(range.start).getTime() / TELEMETRY_HOUR_MS) * TELEMETRY_HOUR_MS,
      end: Math.ceil(parseCalendarDate(nextCalendarDate(range.end)).getTime() / TELEMETRY_HOUR_MS) * TELEMETRY_HOUR_MS,
    };
  }
  const end = Math.floor(nowMs / TELEMETRY_HOUR_MS) * TELEMETRY_HOUR_MS + TELEMETRY_HOUR_MS;
  if (range === 'today') return { start: end - 24 * TELEMETRY_HOUR_MS, end };
  const start = range === '7d' ? local4hStart(new Date(nowMs)) : new Date(nowMs);
  if (range === '7d') start.setHours(start.getHours() - 41 * 4);
  else {
    start.setDate(start.getDate() - 29);
    start.setHours(0, 0, 0, 0);
  }
  return { start: Math.ceil(start.getTime() / TELEMETRY_HOUR_MS) * TELEMETRY_HOUR_MS, end };
};

export const dashboardRangeIsCurrent = (range: DashboardRange, nowMs: number): boolean => {
  if (typeof range === 'string') return true;
  const today = calendarDate(new Date(nowMs));
  return range.start <= today && today <= range.end;
};

export const sameDashboardRange = (left: DashboardRange, right: DashboardRange): boolean =>
  typeof left === 'string' || typeof right === 'string'
    ? left === right
    : left.start === right.start && left.end === right.end;

const presetGranularity = (range: DashboardPreset): DashboardGranularity =>
  range === 'today' ? 'hour' : range === '7d' ? '4h' : 'day';

export const dashboardFixedRangeQuery = (range: DashboardRange, nowMs: number) => {
  const { start, end } = dashboardInterval(range, nowMs);
  const hours = (end - start) / TELEMETRY_HOUR_MS;
  const bucket: DashboardGranularity = typeof range === 'string'
    ? presetGranularity(range)
    : AUTO_GRANULARITIES.find(candidate => hours <= telemetryBucketHours(candidate) * AUTO_BUCKET_TARGET)
      ?? `${Math.ceil(hours / (24 * AUTO_BUCKET_TARGET))}d`;
  return { start: telemetryHourKey(start), end: telemetryHourKey(end), bucket };
};

export const dashboardFixedBucketFrames = (range: DashboardRange, nowMs: number): DashboardBucketFrame[] => {
  const query = dashboardFixedRangeQuery(range, nowMs);
  const width = telemetryBucketHours(query.bucket) * TELEMETRY_HOUR_MS;
  const end = parseTelemetryHour(query.end);
  const frames: DashboardBucketFrame[] = [];
  for (let start = parseTelemetryHour(query.start); start < end; start += width) {
    frames.push({ date: new Date(start), key: telemetryHourKey(start), start, end: Math.min(start + width, end) });
  }
  return frames;
};

export const parseDashboardRange = (search: URLSearchParams): DashboardRange => {
  if (search.get('r') === 'custom') {
    const range = { start: search.get('start') ?? '', end: search.get('end') ?? '' };
    validateCalendarRange(range);
    return range;
  }
  const range = search.get('r');
  return range === '7d' || range === '30d' ? range : 'today';
};

export const serializeDashboardRange = (search: URLSearchParams, range: DashboardRange): void => {
  if (typeof range === 'string') {
    if (range !== 'today') search.set('r', range);
  } else {
    validateCalendarRange(range);
    search.set('r', 'custom');
    search.set('start', range.start);
    search.set('end', range.end);
  }
};

export const chartTickValues = <T extends { date: Date }>(buckets: T[], desired = 7): T[] => {
  if (buckets.length <= 8) return buckets;
  const count = Math.min(desired, buckets.length);
  return Array.from({ length: count }, (_, index) => buckets[Math.round(index * (buckets.length - 1) / (count - 1))]!);
};

export const formatAxisDate = numericDateTime;

const formatBucketInterval = (frame: DashboardBucketFrame): string => {
  const start = new Date(frame.start);
  const end = new Date(frame.end);
  return `${numericDateTime(start)} - ${calendarDate(start) === calendarDate(end) ? numericTime(end) : numericDateTime(end)}`;
};

export const dashboardChartBuckets = (range: DashboardRange, nowMs: number): ChartBucket[] =>
  dashboardFixedBucketFrames(range, nowMs).map(frame => ({ ...frame, label: formatBucketInterval(frame) }));

export const formatCalloutTitle = (
  value: Date | number | string,
  labels: ReadonlyMap<number, string>,
  locale: string,
) => value instanceof Date
  ? labels.get(value.getTime()) ?? formatAxisDate(value)
  : typeof value === 'number' ? value.toLocaleString(locale) : value;
