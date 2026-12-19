import { api, callApi, type GlobalError } from '../../api/client';
import { upstreamWebRegistry } from '../../upstreams';
import { isResetRange, type DashboardRange } from './dashboard-time';
import { upstreamMetricIdentityKey, type UpstreamMetricDisplay, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

export const readMetricSeries = (upstreamId: string, signal: AbortSignal, before?: number) =>
  callApi(() => api.api['upstream-metrics'].series.$get({ query: { upstream_id: upstreamId, ...(before !== undefined && { before }) } }, { init: { signal } }));

type MetricSeries = NonNullable<Awaited<ReturnType<typeof readMetricSeries>>['data']>;

export const metricResolver = (kind: MetricSeries['kind']) => kind === null ? undefined : upstreamWebRegistry.find(kind)?.resolveMetricDisplays;

export const resetWindows = ({ kind, records }: MetricSeries) => {
  const resolve = metricResolver(kind);
  return resolve?.(records, { quotaDisplay: 'remaining' }).flatMap(({ identity, display }) =>
    display.resetAt === undefined ? [] : [{ identity, display, full: display.resetAt, key: upstreamMetricIdentityKey(identity) }]);
};

export const readResets = (
  upstreamId: string, metric: UpstreamMetricIdentity, full: NonNullable<UpstreamMetricDisplay['resetAt']>,
  before: number, signal: AbortSignal, from?: number,
) => callApi(() => api.api['upstream-metrics'].resets.$post({
  json: { upstream_id: upstreamId, metric, full, before, ...(from !== undefined && { from }) },
}, { init: { signal } }));

// Recheck URL boundaries against the selected upstream. Only an open cycle follows a new reset.
export const resolveResetRange = async (
  upstreamId: string | null, range: DashboardRange, at: number, signal: AbortSignal,
): Promise<{ range: DashboardRange; error: GlobalError | null }> => {
  if (!isResetRange(range)) return { range, error: null };
  const fallback = { range: 'today', error: null } as const;
  if (range.upstreamId !== upstreamId || range.start >= at) return fallback;
  const series = await readMetricSeries(upstreamId, signal, at);
  if (series.error) return { range, error: series.error };
  const window = resetWindows(series.data)?.find(item => item.key === upstreamMetricIdentityKey(range.metric));
  if (!window) return fallback;
  const current = range.end === null;
  const result = await readResets(upstreamId, window.identity, window.full, at, signal, current ? undefined : range.start);
  if (result.error) return { range, error: result.error };
  const [start, next] = result.data.starts;
  if (start === undefined || (!current && (start !== range.start || next === undefined))) return fallback;
  const end = current ? null : next!;
  return { range: start === range.start && end === range.end ? range : { ...range, start, end }, error: null };
};
