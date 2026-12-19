import {
  parseMetricsHour,
  METRICS_HOUR_MS,
  type MetricsBucketGranularity,
  metricsBucketHours,
  metricsHourBucketSizes,
  metricsHourKey,
} from '@floway-dev/gateway-contracts';
import { normalizeUpstreamMetricIdentity, upstreamMetricIdentityKey, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';
import { calendarDate, nextCalendarDate, parseCalendarDate, validateCalendarRange, type CalendarDateRange, numericDateTime, numericTime } from '@floway-dev/web-lib';

export type DashboardPreset = 'today' | '7d' | '30d';
export interface DashboardResetRange {
  kind: 'reset-cycle';
  upstreamId: string;
  metric: UpstreamMetricIdentity;
  start: number;
  /** Null follows the current cycle; a closed cycle stays on the same reset. */
  end: number | null;
}
export type DashboardRange = DashboardPreset | CalendarDateRange | DashboardResetRange;
export const isResetRange = (range: DashboardRange): range is DashboardResetRange =>
  typeof range !== 'string' && 'kind' in range;
export const isCalendarRange = (range: DashboardRange): range is CalendarDateRange =>
  typeof range !== 'string' && !isResetRange(range);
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

const hourStart = (ms: number) => Math.floor(ms / METRICS_HOUR_MS) * METRICS_HOUR_MS;

const validateResetRange = ({ start, end }: DashboardResetRange) => {
  if (!Number.isSafeInteger(start) || start < 0 || (end !== null && (!Number.isSafeInteger(end) || end <= start))) {
    throw new RangeError('Invalid reset cycle boundaries');
  }
  metricsHourKey(hourStart(start));
  if (end !== null) metricsHourKey(hourStart(end));
};

export const dashboardInterval = (range: DashboardRange, nowMs: number): { start: number; end: number } => {
  if (isResetRange(range)) {
    validateResetRange(range);
    const start = hourStart(range.start);
    // Assign a boundary hour to the cycle that starts in it: usage and
    // performance rollups cannot split it. A same-hour reset still shows its
    // enclosing bucket, the finest resolution the store retains.
    const end = Math.max(start + METRICS_HOUR_MS, range.end === null
      ? hourStart(nowMs) + METRICS_HOUR_MS
      : hourStart(range.end));
    return { start, end };
  }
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

export const dashboardRangeIsCurrent = (range: DashboardRange, nowMs: number): boolean => {
  if (typeof range === 'string') return true;
  if (isResetRange(range)) return range.end === null;
  const today = calendarDate(new Date(nowMs));
  return range.start <= today && today <= range.end;
};

export const sameDashboardRange = (left: DashboardRange, right: DashboardRange): boolean => {
  if (typeof left === 'string' || typeof right === 'string') return left === right;
  if (isResetRange(left) || isResetRange(right)) return isResetRange(left) && isResetRange(right)
    && left.upstreamId === right.upstreamId && upstreamMetricIdentityKey(left.metric) === upstreamMetricIdentityKey(right.metric)
    && left.start === right.start && left.end === right.end;
  return left.start === right.start && left.end === right.end;
};

const presetGranularity = (range: DashboardPreset): DashboardGranularity =>
  range === 'today' ? 'hour' : range === '7d' ? '4h' : 'day';

export const dashboardFixedRangeQuery = (range: DashboardRange, nowMs: number) => {
  const { start, end } = dashboardInterval(range, nowMs);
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

export const parseDashboardRange = (search: URLSearchParams): DashboardRange => {
  if (search.get('r') === 'reset-cycle') {
    const upstreamId = search.get('ru');
    const identity = JSON.parse(search.get('rm') ?? 'null') as UpstreamMetricIdentity | null;
    const start = search.get('start');
    const end = search.get('end');
    if (!upstreamId || identity === null || start === null || !/^\d+$/.test(start) || (end !== null && !/^\d+$/.test(end))) {
      throw new TypeError('A reset cycle requires an upstream, metric, and boundaries');
    }
    const range: DashboardResetRange = {
      kind: 'reset-cycle', upstreamId, metric: normalizeUpstreamMetricIdentity(identity.name, identity.labels),
      start: Number(start), end: end === null ? null : Number(end),
    };
    validateResetRange(range);
    return range;
  }
  if (search.get('r') === 'custom') {
    const range = { start: search.get('start') ?? '', end: search.get('end') ?? '' };
    validateCalendarRange(range);
    return range;
  }
  const range = search.get('r');
  return range === '7d' || range === '30d' ? range : 'today';
};

export const serializeDashboardRange = (search: URLSearchParams, range: DashboardRange): void => {
  if (isResetRange(range)) {
    validateResetRange(range);
    search.set('r', 'reset-cycle');
    search.set('ru', range.upstreamId);
    search.set('rm', JSON.stringify(normalizeUpstreamMetricIdentity(range.metric.name, range.metric.labels)));
    search.set('start', String(range.start));
    if (range.end !== null) search.set('end', String(range.end));
    return;
  }
  if (typeof range === 'string') {
    if (range !== 'today') search.set('r', range);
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
