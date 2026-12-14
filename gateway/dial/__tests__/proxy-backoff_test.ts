import { describe, expect, it } from 'vitest';

import { PROXY_DIAL_BACKOFF_POLICY, proxyDialBackoffDelaySeconds } from '../src/proxy-backoff.ts';

describe('proxyDialBackoffDelaySeconds', () => {
  it('doubles from 60s and caps at 1h under the default dial policy', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 1000].map(n => proxyDialBackoffDelaySeconds(n, PROXY_DIAL_BACKOFF_POLICY)))
      .toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
  });

  it('rejects negative or non-integer failure counts', () => {
    expect(() => proxyDialBackoffDelaySeconds(-1)).toThrow(RangeError);
    expect(() => proxyDialBackoffDelaySeconds(1.5)).toThrow(RangeError);
  });
});
