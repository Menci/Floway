import type { ProxyDialBackoffPolicy } from '@floway-dev/gateway-repo';

// Geometric dial cooldown schedule for a (proxy, upstream) pair:
// 60s on the first failure, doubling each consecutive failure up to 1h.
export const PROXY_DIAL_BACKOFF_POLICY: ProxyDialBackoffPolicy = {
  initialDelaySeconds: 60,
  maxDelaySeconds: 3600,
};
