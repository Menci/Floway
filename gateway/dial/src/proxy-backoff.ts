import type { ProxyDialBackoffPolicy } from '@floway-dev/gateway-repo';

// Geometric dial cooldown schedule for a (proxy, upstream) pair:
// 60s on the first failure, doubling each consecutive failure up to 1h.
export const PROXY_DIAL_BACKOFF_POLICY: ProxyDialBackoffPolicy = {
  initialDelaySeconds: 60,
  maxDelaySeconds: 3600,
};

export const proxyDialBackoffDelaySeconds = (
  previousFailCount: number,
  policy: ProxyDialBackoffPolicy = PROXY_DIAL_BACKOFF_POLICY,
): number => {
  if (!Number.isSafeInteger(previousFailCount) || previousFailCount < 0) {
    throw new RangeError(`previousFailCount must be a non-negative safe integer, got ${previousFailCount}`);
  }
  const maxShift = Math.min(30, Math.ceil(Math.log2(policy.maxDelaySeconds / policy.initialDelaySeconds)));
  return Math.min(policy.maxDelaySeconds, policy.initialDelaySeconds * (2 ** Math.min(previousFailCount, maxShift)));
};
