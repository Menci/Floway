import { z } from 'zod';

import { normalizeUpstreamMetricIdentity, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

// The shared normalizer preserves every label key, including those omitted by z.record.
export const upstreamMetricIdentitySchema = z.object({ name: z.string(), labels: z.unknown() }).transform(({ name, labels }, ctx) => {
  try {
    return normalizeUpstreamMetricIdentity(name, labels);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    ctx.addIssue({ code: 'custom', message: error.message });
    return z.NEVER;
  }
});

export interface UpstreamMetricRecord extends UpstreamMetricIdentity {
  upstreamId: string;
  value: number;
  timestamp: number;
}
