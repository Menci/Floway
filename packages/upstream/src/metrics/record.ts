import { normalizeUpstreamMetricIdentity, type UpstreamMetricIdentity } from './identity.ts';
import type { UpstreamRuntimeRepo } from '../repo.ts';

export interface UpstreamMetricObservation extends UpstreamMetricIdentity {
  value: number;
}

export type UpstreamMetrics = readonly UpstreamMetricObservation[];

export const recordUpstreamMetrics = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  metrics: UpstreamMetrics,
  timestamp: number,
): Promise<void> => {
  await Promise.all(metrics.map(metric => {
    const identity = normalizeUpstreamMetricIdentity(metric.name, metric.labels);
    return repo.recordUpstreamMetric(upstreamId, identity.name, identity.labels, metric.value, timestamp);
  }));
};
