import {
  parseMetricsHour,
  METRICS_HOUR_MS,
  type MetricsBucketGranularity,
  metricsBucketHours,
  metricsBucketStart,
  metricsHourBucketSizes,
  metricsHourKey,
} from '@floway-dev/gateway-contracts';
import { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey, type UpstreamKind, type UpstreamMetricDisplay, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';
import { calendarDate, nextCalendarDate, parseCalendarDate, validateCalendarRange, type CalendarDateRange, numericDateTime, numericTime } from '@floway-dev/web-lib';

export type DashboardPreset = 'today' | '7d' | '30d';
export interface DashboardResetRange {
  kind: 'reset-cycle';
  upstreamId: string;
  metric: UpstreamMetricIdentity;
  // Only the picker or a fresh series lookup can supply this rule. URLs carry the metric alone.
  rule?: { kind: UpstreamKind; full: NonNullable<UpstreamMetricDisplay['resetAt']>; registryVersion: number };
  start: number;
  end: number | null;
}
export type DashboardRange = DashboardPreset | CalendarDateRange | DashboardResetRange;
export const isResetRange = (range: DashboardRange): range is DashboardResetRange =>
  typeof range === 'object' && 'kind' in range;
export type DashboardGranularity = Exclude<MetricsBucketGranularity, 'all' | 'week' | 'month' | 'year'>;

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
const AUTO_GRANULARITIES: DashboardGranularity[] = [...Object.keys(metricsHourBucketSizes) as Array<keyof typeof metricsHourBucketSizes>, 'day'];

export const dashboardInterval = (range: DashboardRange, nowMs: number): { start: number; end: number } => {
  if (isResetRange(range)) return { start: range.start, end: range.end ?? nowMs };
  if (typeof range !== 'string') {
    validateCalendarRange(range);
    return {
      start: Math.ceil(parseCalendarDate(range.start).getTime() / METRICS_HOUR_MS) * METRICS_HOUR_MS,
      end: Math.ceil(parseCalendarDate(nextCalendarDate(range.end)).getTime() / METRICS_HOUR_MS) * METRICS_HOUR_MS,
    };
  }
  const end = Math.floor(nowMs / METRICS_HOUR_MS) * METRICS_HOUR_MS + METRICS_HOUR_MS;
  if (range === 'today') return { start: end - 24 * METRICS_HOUR_MS, end };
  const start = range === '7d' ? local4hStart(new Date(nowMs)) : new Date(nowMs);
  if (range === '7d') start.setHours(start.getHours() - 41 * 4);
  else {
    start.setDate(start.getDate() - 29);
    start.setHours(0, 0, 0, 0);
  }
  return { start: Math.ceil(start.getTime() / METRICS_HOUR_MS) * METRICS_HOUR_MS, end };
};

// A reset owns its entire hour. Two resets within that hour share a bucket.
export const resetCycleHours = (range: DashboardResetRange, nowMs: number) => {
  const start = metricsBucketStart(range.start, 0, 1);
  const end = metricsBucketStart(range.end ?? nowMs, 0, 1) + (range.end === null ? METRICS_HOUR_MS : 0);
  return { start, end: Math.max(start + METRICS_HOUR_MS, end) };
};

export const dashboardRangeIsCurrent = (range: DashboardRange, nowMs: number): boolean => {
  if (typeof range === 'string') return true;
  if (isResetRange(range)) return range.end === null;
  const today = calendarDate(new Date(nowMs));
  return range.start <= today && today <= range.end;
};

export const sameDashboardRange = (left: DashboardRange, right: DashboardRange): boolean => {
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  if (left.start !== right.start || left.end !== right.end) return false;
  return !isResetRange(left) || (isResetRange(right) && left.upstreamId === right.upstreamId
    && upstreamMetricIdentityKey(left.metric) === upstreamMetricIdentityKey(right.metric));
};

const presetGranularity = (range: DashboardPreset): DashboardGranularity =>
  range === 'today' ? 'hour' : range === '7d' ? '4h' : 'day';

export const dashboardFixedRangeQuery = (range: DashboardRange, nowMs: number) => {
  const { start, end } = isResetRange(range) ? resetCycleHours(range, nowMs) : dashboardInterval(range, nowMs);
  const hours = (end - start) / METRICS_HOUR_MS;
  const bucket: DashboardGranularity = typeof range === 'string'
    ? presetGranularity(range)
    : AUTO_GRANULARITIES.find(candidate => hours <= metricsBucketHours(candidate) * AUTO_BUCKET_TARGET)
      ?? `${Math.ceil(hours / (24 * AUTO_BUCKET_TARGET))}d`;
  return { start: metricsHourKey(start), end: metricsHourKey(end), bucket };
};

export const dashboardFixedBucketFrames = (range: DashboardRange, nowMs: number): DashboardBucketFrame[] => {
  const query = dashboardFixedRangeQuery(range, nowMs);
  const width = metricsBucketHours(query.bucket) * METRICS_HOUR_MS;
  const end = parseMetricsHour(query.end);
  const frames: DashboardBucketFrame[] = [];
  for (let start = parseMetricsHour(query.start); start < end; start += width) {
    frames.push({ date: new Date(start), key: metricsHourKey(start), start, end: Math.min(start + width, end) });
  }
  return frames;
};

const parseResetTime = (value: string | null): number => {
  const time = Number(value);
  if (!value || !/^\d+$/.test(value) || !Number.isFinite(new Date(time).getTime())) throw new RangeError('Invalid reset time');
  return time;
};

export const parseDashboardRange = (search: URLSearchParams): DashboardRange => {
  const kind = search.get('r');
  if (kind === 'reset-cycle') {
    const upstreamId = search.get('ru');
    const identity: unknown = JSON.parse(search.get('rm') ?? 'null');
    if (!upstreamId || !identity || typeof identity !== 'object' || !('name' in identity) || !('labels' in identity)) {
      throw new TypeError('Missing reset cycle upstream or metric');
    }
    const metric = normalizeUpstreamMetricIdentity(identity.name, identity.labels);
    const start = parseResetTime(search.get('start'));
    const end = search.has('end') ? parseResetTime(search.get('end')) : null;
    if (end !== null && end <= start) throw new RangeError('Reset cycle end must follow its start');
    return { kind, upstreamId, metric, start, end };
  }
  if (kind === 'custom') {
    const range = { start: search.get('start') ?? '', end: search.get('end') ?? '' };
    validateCalendarRange(range);
    return range;
  }
  return kind === '7d' || kind === '30d' ? kind : 'today';
};

export const serializeDashboardRange = (search: URLSearchParams, range: DashboardRange): void => {
  if (typeof range === 'string') {
    if (range !== 'today') search.set('r', range);
  } else if (isResetRange(range)) {
    search.set('r', range.kind);
    search.set('ru', range.upstreamId);
    search.set('rm', JSON.stringify(range.metric));
    search.set('start', String(range.start));
    if (range.end !== null) search.set('end', String(range.end));
  } else {
    validateCalendarRange(range);
    search.set('r', 'custom');
    search.set('start', range.start);
    search.set('end', range.end);
  }
};

const formatBucketInterval = (frame: DashboardBucketFrame): string => {
  const start = new Date(frame.start);
  const end = new Date(frame.end);
  return `${numericDateTime(start)} - ${calendarDate(start) === calendarDate(end) ? numericTime(end) : numericDateTime(end)}`;
};

export const dashboardChartBuckets = (range: DashboardRange, nowMs: number): ChartBucket[] =>
  dashboardFixedBucketFrames(range, nowMs).map(frame => ({ ...frame, label: formatBucketInterval(frame) }));
