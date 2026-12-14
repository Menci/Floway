export const METRICS_HOUR_MS = 3_600_000;
const METRICS_DAY_MS = 24 * METRICS_HOUR_MS;
export const metricsHourBucketSizes = { hour: 1, '2h': 2, '4h': 4, '6h': 6, '8h': 8, '12h': 12 } as const;
export type MetricsHourlyBucket = keyof typeof metricsHourBucketSizes;
export const metricsBucketGranularities = [...Object.keys(metricsHourBucketSizes) as MetricsHourlyBucket[], 'day', 'week', 'month', 'year', 'all'] as const;
type NamedMetricsBucket = typeof metricsBucketGranularities[number];
export type MetricsBucketGranularity = NamedMetricsBucket | `${number}d`;

interface MetricsBucketZone {
  timeZone?: string | undefined;
  timezoneOffsetMinutes: number;
}
export type MetricsBucketOptions = MetricsBucketZone & (
  { bucket: NamedMetricsBucket; start?: string } | { bucket: `${number}d`; start: string }
);

export const isMetricsHourlyBucket = (bucket: MetricsBucketGranularity): bucket is MetricsHourlyBucket => Object.hasOwn(metricsHourBucketSizes, bucket);
export const isMetricsBucketGranularity = (value: unknown): value is MetricsBucketGranularity => typeof value === 'string' && (
  metricsBucketGranularities.some(bucket => bucket === value)
  || /^[1-9]\d*d$/.test(value) && Number.isSafeInteger(Number(value.slice(0, -1)))
);

export const metricsBucketHours = (bucket: Exclude<MetricsBucketGranularity, 'all' | 'month' | 'year'>): number => {
  if (isMetricsHourlyBucket(bucket)) return metricsHourBucketSizes[bucket];
  if (bucket === 'day') return 24;
  if (bucket === 'week') return 7 * 24;
  return Number(bucket.slice(0, -1)) * 24;
};

export const metricsBucketStart = (hourMs: number, originMs: number, widthHours: number): number => {
  const widthMs = widthHours * METRICS_HOUR_MS;
  return originMs + Math.floor((hourMs - originMs) / widthMs) * widthMs;
};

// Calendar buckets index civil dates in UTC and choose boundaries in local time.
export const metricsDayOrdinal = (date: string): number => Date.parse(`${date}T00:00:00Z`) / METRICS_DAY_MS;

export const parseMetricsHour = (hour: string): number => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) throw new RangeError('Metrics timestamps must be UTC hours');
  const ms = Date.parse(`${hour}:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 13) !== hour) {
    throw new RangeError('Invalid metrics UTC hour');
  }
  return ms;
};

export const metricsHourKey = (ms: number): string => {
  if (!Number.isFinite(ms) || ms % METRICS_HOUR_MS !== 0) throw new RangeError('Metrics timestamps must align to UTC hours');
  return new Date(ms).toISOString().slice(0, 13);
};

const part = (parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes) => {
  const value = parts.find(candidate => candidate.type === type)?.value;
  if (value === undefined) throw new Error(`Timezone formatter omitted ${type}`);
  return value;
};

export const createMetricsBucket = ({ bucket, timeZone, timezoneOffsetMinutes, start }: MetricsBucketOptions) => {
  if (!isMetricsBucketGranularity(bucket)) throw new RangeError('Invalid metrics bucket granularity');
  const formatter = timeZone === undefined ? null : new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const localTimestamp = (hour: string): string => {
    const utcMs = parseMetricsHour(hour);
    return formatter === null
      ? new Date(utcMs - timezoneOffsetMinutes * 60_000).toISOString().slice(0, 13)
      : (() => {
          const parts = formatter.formatToParts(new Date(utcMs));
          return `${part(parts, 'year')}-${part(parts, 'month')}-${part(parts, 'day')}T${part(parts, 'hour')}`;
        })();
  };
  const dayBucket = (() => {
    if (!bucket.endsWith('d')) return null;
    if (start === undefined) throw new RangeError('Multi-day metrics buckets require the query start');
    return { size: Number(bucket.slice(0, -1)), origin: metricsDayOrdinal(localTimestamp(start).slice(0, 10)) };
  })();
  return (hour: string): string => {
    if (bucket === 'all') return 'all';
    const local = localTimestamp(hour);
    if (dayBucket !== null) {
      const { size, origin } = dayBucket;
      const index = Math.floor((metricsDayOrdinal(local.slice(0, 10)) - origin) / size);
      return new Date((origin + index * size) * METRICS_DAY_MS).toISOString().slice(0, 10);
    }
    if (bucket === 'hour') return local;
    if (bucket === 'day') return local.slice(0, 10);
    if (bucket === 'month') return local.slice(0, 7);
    if (bucket === 'year') return local.slice(0, 4);
    if (bucket === 'week') {
      const date = new Date(`${local.slice(0, 10)}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
      return date.toISOString().slice(0, 10);
    }
    const hourOfDay = Number(local.slice(11, 13));
    const divisor = metricsHourBucketSizes[bucket as MetricsHourlyBucket];
    return `${local.slice(0, 11)}${String(hourOfDay - hourOfDay % divisor).padStart(2, '0')}`;
  };
};
