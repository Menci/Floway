import type { DashboardGranularity } from './dashboard-time';
import {
  parseMetricsHour,
  METRICS_HOUR_MS,
  metricsBucketHours,
  type MonitoringOverviewScope,
  type MonitoringOverviewSnapshot,
} from '@floway-dev/gateway-contracts';

type Window = { start: string; end: string };
type BucketGrid = { start: string; bucket: DashboardGranularity };
type Snapshot = MonitoringOverviewSnapshot<Window>;

const crossesBucket = (buckets: readonly Window[], hour: string): boolean =>
  buckets.some(bucket => bucket.start < hour && hour < bucket.end);

export const sameMonitoringBucketGrid = (previous: BucketGrid, next: BucketGrid): boolean =>
  previous.bucket === next.bucket
  && (parseMetricsHour(next.start) - parseMetricsHour(previous.start)) % (metricsBucketHours(next.bucket) * METRICS_HOUR_MS) === 0;

export const canContinueMonitoringSnapshot = <T extends Snapshot>(previous: T | undefined, window: Window): previous is T =>
  previous !== undefined && previous.start <= window.start && previous.end <= window.end
  && !crossesBucket(previous.buckets, window.start);

export const sameMonitoringScope = (left: MonitoringOverviewScope, right: MonitoringOverviewScope): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const mergeMetadata = <T extends { id: string | number }>(previous: T[], next: T[]): T[] =>
  [...new Map([...previous, ...next].map(value => [value.id, value])).values()];

export const mergeMonitoringSnapshot = <T extends Snapshot>(
  previous: T | undefined,
  response: T,
  start: string,
): T => {
  if (response.reset) return response;
  if (previous === undefined) throw new Error('Monitoring delta requires a baseline');
  if (crossesBucket(previous.buckets, response.start)) throw new Error('Monitoring delta crosses a retained bucket');
  return {
    ...response,
    start,
    buckets: [...previous.buckets.filter(bucket => bucket.start >= start && bucket.end <= response.start), ...response.buckets],
    users: response.metadataVisibility.complete ? response.users : mergeMetadata(previous.users, response.users),
    upstreams: response.metadataVisibility.complete ? response.upstreams : mergeMetadata(previous.upstreams, response.upstreams),
  };
};
