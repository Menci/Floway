import type { UpstreamRuntimeRepo } from '../repo.ts';
import {
  normalizeUpstreamMetricIdentity,
  type UpstreamMetricObservation,
  type UpstreamMetrics,
} from '@floway-dev/upstream-shared';

export type { UpstreamMetricObservation, UpstreamMetrics };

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
