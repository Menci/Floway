import { expect, test, vi } from 'vitest';

import { dashboardFixedRangeQuery } from '../../../src/components/telemetry/dashboard-time';
import { canContinueTelemetrySnapshot, mergeTelemetrySnapshot } from '../../../src/components/telemetry/snapshot';
import { createUsageOverviewLoader } from '../../../src/components/usage/data';
import { usageOverviewForDisplay } from '../../../src/components/usage/overview';
import type { TokenUsageOverviewBucket, TokenUsageOverviewResponse } from '@floway-dev/gateway-contracts';

const bucket = (
  start: string, end: string, group: string, requests: number, cost: `${number}` | null,
): TokenUsageOverviewBucket => {
  const row = { group, requests, metrics: [{ metric: 'input_tokens', quantity: '9007199254740992.1' }] as const, cost };
  return {
    start, end, bucket: `${start.slice(0, 10)}T00`,
    axes: {
      none: [{ ...row, group: 'all', metrics: [...row.metrics] }],
      model: [{ ...row, metrics: [...row.metrics] }],
      keyId: [], upstream: [], userId: [],
    },
    dimensionValues: { models: [group], keyIds: [], upstreams: [], userIds: [] },
  };
};

test('a rolling overview replaces overlapping hours and adds the remaining intervals exactly', () => {
  const baseline: TokenUsageOverviewResponse = {
    cursor: 'before', reset: true, start: '2026-04-29T00', end: '2026-04-30T15',
    buckets: [
      bucket('2026-04-29T04', '2026-04-29T18', 'expired', 100, '100'),
      bucket('2026-04-30T12', '2026-04-30T13', 'model-a', 1, null),
      bucket('2026-04-30T13', '2026-04-30T14', 'model-b', 99, '99'),
    ],
    scope: { actorId: 1, ownedKeyIds: [], visibility: { userIds: [], upstreamIds: [] } },
    metadataVisibility: { complete: false, userIds: [], upstreamIds: [] },
    keys: [], upstreams: [], users: [],
  };
  const start = '2026-04-30T00';
  const delta: TokenUsageOverviewResponse = {
    ...baseline, cursor: 'after', reset: false, start: '2026-04-30T13', end: '2026-05-02T10',
    buckets: [
      bucket('2026-04-30T13', '2026-04-30T14', 'model-b', 2, '0.125'),
      bucket('2026-05-01T04', '2026-05-01T18', 'model-a', 1, '0.125'),
      bucket('2026-05-02T09', '2026-05-02T10', 'model-b', 1, '0'),
    ],
  };
  expect(canContinueTelemetrySnapshot(baseline, { start, end: delta.end })).toBe(true);
  expect(canContinueTelemetrySnapshot(baseline, { start: '2026-04-29T12', end: delta.end })).toBe(false);
  const snapshot = mergeTelemetrySnapshot(baseline, delta, start);
  expect(mergeTelemetrySnapshot(snapshot, delta, start)).toEqual(snapshot);
  const usage = usageOverviewForDisplay(snapshot, 'model');
  expect(usage.series.map(({ bucket, group, requests }) => [bucket, group, requests])).toEqual([
    ['2026-04-30T00', 'model-a', 1], ['2026-04-30T00', 'model-b', 2],
    ['2026-05-01T00', 'model-a', 1], ['2026-05-02T00', 'model-b', 1],
  ]);
  expect(usage.axes.none[0]).toMatchObject({ requests: 5, cost: '0.25', metrics: { input_tokens: '36028797018963968.4' } });
  expect(usage.axes.model.map(({ group, requests }) => [group, requests])).toEqual([['model-a', 2], ['model-b', 3]]);
  expect(usage.dimensionValues.models).toEqual(['model-a', 'model-b']);
});

test('Usage keeps a baseline across metadata and display changes and replaces it on revocation', async () => {
  const loadedAt = Date.UTC(2026, 3, 30, 14, 20);
  const { start, end } = dashboardFixedRangeQuery('30d', loadedAt);
  const cursor = '2026-04-30T13';
  const initial: TokenUsageOverviewResponse = {
    start, end, cursor, reset: true,
    buckets: [bucket('2026-04-29T04', '2026-04-29T05', 'model-a', 4, null)],
    scope: { actorId: 1, ownedKeyIds: [], visibility: { userIds: [1, 2], upstreamIds: [] } },
    metadataVisibility: { complete: false, userIds: [1, 2], upstreamIds: [] },
    keys: [], upstreams: [],
    users: [{ id: 1, username: 'operator' }, { id: 2, username: 'before' }],
  };
  const renamed: TokenUsageOverviewResponse = {
    ...initial, reset: false, start: cursor, buckets: [],
    users: [{ id: 1, username: 'operator' }, { id: 2, username: 'after' }],
  };
  const reduced: TokenUsageOverviewResponse = {
    ...renamed,
    scope: { ...renamed.scope, visibility: { userIds: [1], upstreamIds: [] } },
    metadataVisibility: { ...renamed.metadataVisibility, userIds: [1] },
    users: renamed.users.slice(0, 1),
  };
  const responses = [initial, renamed, reduced, { ...reduced, start, reset: true }];
  const cursors: Array<string | null> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    expect(url.searchParams.get('format')).toBe('fixed-buckets');
    cursors.push(url.searchParams.get('cursor'));
    const response = responses.shift();
    if (!response) throw new Error('Unexpected Usage request');
    return Response.json(response);
  }));
  try {
    const load = createUsageOverviewLoader();
    const filters = { model: ['model-a', 'model-b'], userId: [], upstream: [], keyId: [] };
    const signal = new AbortController().signal;
    expect((await load('30d', 'model', filters, loadedAt, signal)).data?.axes.none[0]?.requests).toBe(4);
    const next = await load('30d', 'upstream', { ...filters, model: ['model-b', 'model-a'] }, loadedAt, signal);
    expect(next.data?.axes.none[0]?.requests).toBe(4);
    expect(next.data?.users.at(-1)?.username).toBe('after');
    expect((await load('30d', 'upstream', filters, loadedAt, signal)).data?.axes.none).toEqual([]);
    expect(cursors).toEqual([null, cursor, cursor, null]);
  } finally {
    vi.unstubAllGlobals();
  }
});
