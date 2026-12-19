import { checkMany } from '../access-control/check.ts';
import type { upstreamMetricsQuery, upstreamMetricSeriesQuery, upstreamMetricResetsBody } from '../schemas.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { type AuthedContext, type CtxWithJson, type CtxWithQuery, userFromContext } from '@floway-dev/gateway-runtime';

const visibleUpstream = async (c: AuthedContext, upstreamId: string) => {
  const [allowed] = await checkMany(userFromContext(c), [{
    target: { kind: 'upstream', upstreamId },
    requirement: { permission: 'Upstream.View' },
  }]);
  if (!allowed) return undefined;
  const [upstream] = await getRepo().upstreams.getMetaByIds([upstreamId]);
  return upstream;
};

export const upstreamMetrics = async (c: CtxWithQuery<typeof upstreamMetricsQuery>) => {
  const { upstream_id, start, end, step } = c.req.valid('query');
  if (!await visibleUpstream(c, upstream_id)) return c.json({ error: 'Upstream not found' }, 404);
  return c.json({ records: await getRepo().upstreamMetrics.query(upstream_id, start, end, step), start, end, step });
};

export const upstreamMetricSeries = async (c: CtxWithQuery<typeof upstreamMetricSeriesQuery>) => {
  const { upstream_id, before } = c.req.valid('query');
  const upstream = await visibleUpstream(c, upstream_id);
  const records = upstream && before !== undefined ? await getRepo().upstreamMetrics.latestPerSeries(upstream_id, before) : [];
  return c.json({ kind: upstream?.kind ?? null, records });
};

const RESET_PAGE_SIZE = 24;

export const upstreamMetricResets = async (c: CtxWithJson<typeof upstreamMetricResetsBody>) => {
  const { upstream_id, kind, metric, full, before, from, view } = c.req.valid('json');
  const upstream = await visibleUpstream(c, upstream_id);
  if (!upstream) return c.json({ error: 'Upstream not found' }, 404);
  if (kind !== undefined && upstream.kind !== kind) return c.json({ starts: [], hasMore: false });

  // A refresh needs only the latest reset or the two boundaries of a closed cycle.
  const limit = view === 'cycle' ? (from === undefined ? 1 : 2) : RESET_PAGE_SIZE + 1;
  const starts = await getRepo().upstreamMetrics.resetStarts(upstream_id, metric, full, before, from, limit);
  return c.json({ starts: starts.slice(0, RESET_PAGE_SIZE), hasMore: starts.length > RESET_PAGE_SIZE });
};
