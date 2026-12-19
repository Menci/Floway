import { checkMany } from '../access-control/check.ts';
import type { upstreamMetricsQuery, upstreamResetCyclesQuery } from '../schemas.ts';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { getRepo } from '@floway-dev/gateway-repo';
import { type AuthedContext, type CtxWithQuery, gatewayRuntimeBindingsFromContext, userFromContext } from '@floway-dev/gateway-runtime';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import type { UpstreamControlPlaneRegistry } from '@floway-dev/upstream-control-plane';
import { normalizeUpstreamMetricIdentity, type UpstreamMetricDisplay, type UpstreamMetricIdentity } from '@floway-dev/upstream-shared';

const viewableUpstream = async (c: AuthedContext, upstreamId: string) => {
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
  if (!await viewableUpstream(c, upstream_id)) return c.json({ error: 'Upstream not found' }, 404);
  return c.json({ records: await getRepo().upstreamMetrics.query(upstream_id, start, end, step), start, end, step });
};

interface ResetCycles {
  upstreamId: string;
  supported: boolean;
  metrics: Array<{
    identity: UpstreamMetricIdentity;
    display: Pick<UpstreamMetricDisplay, 'name' | 'labelKey' | 'labelValues' | 'windowSeconds'>;
    starts: number[];
    hasMore?: true;
  }>;
  cycle?: { start: number; end: number | null };
}

const RESET_CYCLE_PAGE_SIZE = 24;

const parseCycleMetric = (value: string): UpstreamMetricIdentity | null => {
  try {
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) && parts.length === 2 ? normalizeUpstreamMetricIdentity(parts[0], parts[1]) : null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
};

const resetCycles = async (
  c: CtxWithQuery<typeof upstreamResetCyclesQuery>,
  resolve: UpstreamRegistration['resolveMetricDisplay'],
) => {
  const { upstream_id, before, after, view, cycle_metric, cycle_start, current } = c.req.valid('query');
  const response: ResetCycles = { upstreamId: upstream_id, supported: resolve !== undefined, metrics: [] };
  if (resolve === undefined || view === 'availability') return c.json(response);

  const repo = getRepo().upstreamMetrics;
  const selectedMetric = cycle_metric === undefined ? undefined : parseCycleMetric(cycle_metric);
  if (selectedMetric === null) return c.json({ error: 'Invalid cycle metric identity' }, 400);
  const identities = selectedMetric === undefined ? await repo.listIdentities(upstream_id, before) : [selectedMetric];
  const metrics = identities.flatMap(identity => {
    const display = resolve(identity, { quotaDisplay: 'remaining' });
    if (display?.resetThreshold === undefined) return [];
    return [{ identity, display, resetThreshold: display.resetThreshold }];
  });

  if (view === 'history' || cycle_metric === undefined) {
    response.metrics = await Promise.all(metrics.map(async ({ identity, display, resetThreshold }) => {
      const { name, labelKey, labelValues, windowSeconds } = display;
      const starts = await repo.queryResetStarts(upstream_id, identity, resetThreshold, before, {
        ...(after === undefined ? {} : { from: after + 1, order: 'asc' }),
        limit: RESET_CYCLE_PAGE_SIZE + 1,
      });
      const page = starts.slice(0, RESET_CYCLE_PAGE_SIZE);
      return {
        identity, display: { name, labelKey, ...(labelValues === undefined ? {} : { labelValues }), windowSeconds },
        starts: after === undefined ? page : page.reverse(), ...(starts.length > RESET_CYCLE_PAGE_SIZE && { hasMore: true as const }),
      };
    }));
    return c.json(response);
  }

  const [metric] = metrics;
  if (metric === undefined) return c.json(response);
  const historical = cycle_start !== undefined && current === undefined;
  const [start, next] = await repo.queryResetStarts(upstream_id, metric.identity, metric.resetThreshold, before, {
    from: cycle_start, order: historical ? 'asc' : 'desc', limit: historical ? 2 : 1,
  });
  if (start === undefined || (historical && (start !== cycle_start || next === undefined))) return c.json(response);
  response.cycle = { start, end: next ?? null };
  return c.json(response);
};

export const createUpstreamResetCycles = (registry: UpstreamControlPlaneRegistry, pluginManager: PluginManager) =>
  async (c: CtxWithQuery<typeof upstreamResetCyclesQuery>) => {
    const upstream = await viewableUpstream(c, c.req.valid('query').upstream_id);
    // Missing and inaccessible upstreams must be indistinguishable to the picker.
    if (upstream === undefined) return await resetCycles(c, undefined);
    return await pluginManager.withPluginLease(
      { upstreams: [upstream.kind] },
      () => gatewayRuntimeBindingsFromContext(c),
      () => resetCycles(c, registry.find(upstream.kind)?.runtime.resolveMetricDisplay),
    );
  };
