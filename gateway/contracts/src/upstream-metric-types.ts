import type { UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

export interface UpstreamMetricRecord extends UpstreamMetricIdentity {
  upstreamId: string;
  value: number;
  timestamp: number;
}
