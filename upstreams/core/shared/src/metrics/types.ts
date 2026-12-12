import type { UpstreamMetricIdentity } from './identity.ts';

export interface UpstreamMetricObservation extends UpstreamMetricIdentity {
  value: number;
}

export type UpstreamMetrics = readonly UpstreamMetricObservation[];
