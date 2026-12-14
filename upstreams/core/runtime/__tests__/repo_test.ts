import { expect, it, vi } from 'vitest';

import { createUpstreamRuntimeRepo, type UpstreamRuntimeRepoSource } from '../src/repo.ts';

const createSource = () => {
  const recorded: Array<{
    upstreamId: string;
    name: string;
    labels: Readonly<Record<string, string | number | boolean | null>>;
    value: number;
    timestamp: number;
  }> = [];
  const source: UpstreamRuntimeRepoSource = {
    upstreams: {
      getById: async () => null,
      saveState: async () => {},
    },
    upstreamMetrics: {
      record: async entry => {
        recorded.push(entry);
      },
    },
  };
  return { source, recorded };
};

it('propagates storage failures and allows retrying an unchanged observation', async () => {
  const { source, recorded } = createSource();
  const error = new Error('Database unavailable');
  const persist = vi.spyOn(source.upstreamMetrics, 'record').mockRejectedValueOnce(error);
  const runtimeRepo = createUpstreamRuntimeRepo(source);

  await expect(
    runtimeRepo.recordUpstreamMetric('up-1', 'quota.remaining', { quota: 'premium_interactions' }, 20, 1_000),
  ).rejects.toBe(error);
  await runtimeRepo.recordUpstreamMetric('up-1', 'quota.remaining', { quota: 'premium_interactions' }, 20, 1_000);

  expect(persist).toHaveBeenCalledTimes(2);
  expect(recorded).toEqual([{
    upstreamId: 'up-1',
    name: 'quota.remaining',
    labels: { quota: 'premium_interactions' },
    value: 20,
    timestamp: 1_000,
  }]);
});

it('rejects invalid observations at the recording boundary', async () => {
  const { source } = createSource();
  const runtimeRepo = createUpstreamRuntimeRepo(source);

  await expect(runtimeRepo.recordUpstreamMetric('up-1', 'metric', {}, NaN, 1_000)).rejects.toThrow(TypeError);
  await expect(runtimeRepo.recordUpstreamMetric('up-1', 'metric', {}, 20, 0.5)).rejects.toThrow(TypeError);
  await expect(runtimeRepo.recordUpstreamMetric('up-1', '', {}, 20, 1_000)).rejects.toThrow(TypeError);
});
