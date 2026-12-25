import type { InferRequestType } from 'hono/client';

import { api, callApi, type ApiResult, type GlobalError } from '../../api/client';
import { ensureWebPluginsSynced } from '../../plugins/loader';
import { upstreamWebRegistry } from '../../upstreams';
import { isResetRange, type DashboardRange } from './dashboard-time';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';

export const readMetricSeries = (upstreamId: string, signal: AbortSignal, before?: number) =>
  callApi(() => api.api['upstream-metrics'].series.$get({ query: { upstream_id: upstreamId, ...(before !== undefined && { before }) } }, { init: { signal } }));

type MetricSeries = NonNullable<Awaited<ReturnType<typeof readMetricSeries>>['data']>;

export const resetWindows = ({ kind, records }: MetricSeries) => {
  if (kind === null) return [];
  const registryVersion = upstreamWebRegistry.getVersion();
  const series = upstreamWebRegistry.find(kind)?.resolveMetricDisplays?.(records, { quotaDisplay: 'remaining' }) ?? [];
  return series.flatMap(({ identity, display }) => display.resetAt === undefined ? [] : [{
    identity, display, key: upstreamMetricIdentityKey(identity), rule: { kind, full: display.resetAt, registryVersion },
  }]);
};

type ResetQuery = InferRequestType<(typeof api.api)['upstream-metrics']['resets']['$post']>['json'];

const readResets = (json: ResetQuery, signal: AbortSignal) =>
  callApi(() => api.api['upstream-metrics'].resets.$post({ json }, { init: { signal } }));

export type ResetWindow = ReturnType<typeof resetWindows>[number];
type ResetPage = { starts: number[]; index: number; older: boolean; newer: boolean };

// The inclusive forward page owns the cursor. Reverse it so the combined
// boundaries run newest first, even when a URL opens deep in history.
export const loadResetPage = async (
  upstreamId: string, { identity, rule }: ResetWindow, at: number, cursor: number | undefined, signal: AbortSignal,
): Promise<ApiResult<ResetPage>> => {
  const read = (before: number, from?: number) => readResets({
    upstream_id: upstreamId, kind: rule.kind, metric: identity, full: rule.full, view: 'history',
    before, ...(from !== undefined && { from }),
  }, signal);
  const [past, recent] = await Promise.all([read(cursor ?? at), cursor === undefined ? null : read(at, cursor)]);
  if (past.error) return past;
  if (recent?.error) return recent;
  const newer = recent?.data.starts.toReversed() ?? [];
  return {
    data: {
      starts: [...newer, ...past.data.starts], index: Math.max(0, newer.length - 1),
      older: past.data.hasMore, newer: recent?.data.hasMore ?? false,
    },
  };
};

// Recheck URL boundaries against the selected upstream. Only an open cycle follows a new reset.
export const resolveResetRange = async (
  upstreamId: string | null, range: DashboardRange, at: number, signal: AbortSignal,
): Promise<{ range: DashboardRange; error: GlobalError | null }> => {
  if (!isResetRange(range)) return { range, error: null };
  const fallback = { range: 'today', error: null } as const;
  if (range.upstreamId !== upstreamId || range.start >= at) return fallback;
  let { rule } = range;
  if (rule?.registryVersion !== upstreamWebRegistry.getVersion()) {
    const series = await readMetricSeries(upstreamId, signal, at);
    if (series.error) return { range, error: series.error };
    // A dashboard deep link can resolve before the layout finishes registering plugin metrics.
    if (series.data.kind !== null) await ensureWebPluginsSynced();
    const key = upstreamMetricIdentityKey(range.metric);
    rule = resetWindows(series.data).find(item => item.key === key)?.rule;
    if (!rule) return fallback;
  }
  const result = await readResets({
    upstream_id: upstreamId, kind: rule.kind, metric: range.metric, full: rule.full, view: 'cycle',
    before: at, ...(range.end !== null && { from: range.start }),
  }, signal);
  if (result.error) return result.error.status === 404 ? fallback : { range, error: result.error };
  const [start, next] = result.data.starts;
  const end = range.end === null ? null : next;
  if (start === undefined || end === undefined || (end !== null && start !== range.start)) return fallback;
  const unchanged = rule === range.rule && start === range.start && end === range.end;
  return { range: unchanged ? range : { ...range, rule, start, end }, error: null };
};
