import { lazy, Suspense, useState } from 'react';

import type { ApiResult } from '../../api/client';
import type { UpstreamRecord } from '../../api/types';
import { loadWithResetCycles } from '../monitoring/reset-cycles';
import { loadUpstreamMetrics } from '../upstream-metrics/data';
import type { UsageOverviewLoader } from '../usage/data';
import type { UsageFilters, UsageGroupBy, UsageOverviewResponse, UsageRange } from '../usage/types';
import { TableExpansionRow } from '@floway-dev/web-ui';

export type UpstreamMetricsQuery = {
  upstreamId: string | null;
  range: UsageRange;
  groupBy: UsageGroupBy;
  filters: UsageFilters;
};

export interface UpstreamMetricsData {
  query: UpstreamMetricsQuery;
  loadedAt: number;
  usage: UsageOverviewResponse;
  metrics: NonNullable<Awaited<ReturnType<typeof loadUpstreamMetrics>>['data']>;
}

type MetricsPanelComponent = (typeof import('./metrics-panel'))['UpstreamMetricsPanel'];

let loadedMetricsPanel: MetricsPanelComponent | null = null;
let metricsPanelLoad: Promise<{ default: MetricsPanelComponent }> | null = null;

// Defer the chart stack until an operator expands a row, while fetching the
// panel chunk alongside the API calls so expansion opens without a second wait.
const loadMetricsPanelModule = (): Promise<{ default: MetricsPanelComponent }> => {
  metricsPanelLoad ??= import('./metrics-panel').then(
    module => {
      loadedMetricsPanel = module.UpstreamMetricsPanel;
      return { default: module.UpstreamMetricsPanel };
    },
    (error: unknown) => {
      metricsPanelLoad = null;
      throw error;
    },
  );
  return metricsPanelLoad;
};

const LazyUpstreamMetricsPanel = lazy(loadMetricsPanelModule);

export const loadUpstreamMetricsPanel = async (query: UpstreamMetricsQuery, loadedAt: number, signal: AbortSignal, loadUsageOverview: UsageOverviewLoader): Promise<ApiResult<UpstreamMetricsData>> => {
  const { upstreamId } = query;
  if (upstreamId === null) throw new TypeError('Upstream metrics require an upstream ID');
  const [loaded] = await Promise.all([
    loadWithResetCycles(upstreamId, query.range, loadedAt, signal, range => Promise.all([
      loadUsageOverview(range, query.groupBy, query.filters, loadedAt, signal),
      loadUpstreamMetrics(upstreamId, range, loadedAt, signal),
    ])),
    loadMetricsPanelModule(),
  ]);
  if (loaded.error) return { error: loaded.error };
  const [usage, metrics] = loaded.data;
  if (usage.error) return { error: usage.error };
  if (metrics.error) return { error: metrics.error };
  return { data: { query: { ...query, range: loaded.range }, loadedAt, usage: usage.data, metrics: metrics.data } };
};

export function UpstreamMetricsRow({ data, immediateCollapse, record, busy, currentUserId, onQueryChange, onRangeEditingChange }: {
  data: UpstreamMetricsData | null;
  immediateCollapse: boolean;
  record: UpstreamRecord;
  busy: boolean;
  currentUserId: string;
  onQueryChange: (next: UpstreamMetricsQuery) => void;
  onRangeEditingChange: (editing: boolean) => void;
}) {
  const [previous, setPrevious] = useState(data);
  const [resident, setResident] = useState(data);
  if (previous !== data || (immediateCollapse && resident !== null)) {
    setPrevious(data);
    if (immediateCollapse) setResident(null);
    else if (data !== null) setResident(data);
  }
  const LoadedPanel = loadedMetricsPanel;
  return <TableExpansionRow columns={6} open={data !== null} onCollapsed={() => setResident(null)}>
    {resident !== null && (LoadedPanel !== null
      ? <LoadedPanel busy={busy} currentUserId={currentUserId} data={resident} record={record}
          onQueryChange={onQueryChange} onRangeEditingChange={onRangeEditingChange} />
      : <Suspense fallback={null}>
          <LazyUpstreamMetricsPanel busy={busy} currentUserId={currentUserId} data={resident} record={record}
            onQueryChange={onQueryChange} onRangeEditingChange={onRangeEditingChange} />
        </Suspense>)}
  </TableExpansionRow>;
}
