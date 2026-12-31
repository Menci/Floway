import { useCallback, useMemo, useState } from 'react';

import { dashboardChartBuckets, dashboardRangeIsCurrent, sameDashboardRange, type DashboardRange } from './dashboard-time';
import { changeMonitoringFilter, changeMonitoringGroupBy } from './filter-state';
import { usePollWhileVisible, useRefreshOnChange, type RefreshControl } from '@floway-dev/web-ui';

const MONITORING_POLL_INTERVAL_MS = 5 * 60_000;

export const useMonitoringPolling = (poll: RefreshControl['poll'], range: DashboardRange, enabled: boolean): void => {
  const pollCurrentRange = useCallback(async (options: { background: boolean }) => {
    if (dashboardRangeIsCurrent(range, Date.now())) await poll(options);
  }, [poll, range]);
  usePollWhileVisible(pollCurrentRange, MONITORING_POLL_INTERVAL_MS, enabled);
};

type Filters = { model: string[]; userId: string[]; keyId: string[] };
type Query<F extends Filters> = { filters: F; groupBy: keyof F & string; range: DashboardRange };

export const useMonitoringQuery = <F extends Filters>(
  { currentUserId, loadedAt, state }: { currentUserId: string; loadedAt: number; state: Query<F> & { hidden: string[] } },
  reload: (query: Query<F>, signal: AbortSignal, options: { background: boolean; requestedAt: number }) => Promise<boolean | Query<F>>,
) => {
  const [query, setQuery] = useState<Query<F>>(() => ({
    filters: state.filters,
    groupBy: state.groupBy,
    range: state.range,
  }));
  const [hiddenSeries, setHiddenSeries] = useState(() => new Set(state.hidden));
  const [editingRange, setEditingRange] = useState(false);
  const onCommit = useCallback((previous: Query<F>, next: Query<F>) => {
    if (previous.groupBy !== next.groupBy) setHiddenSeries(new Set());
  }, []);
  const control = useRefreshOnChange(
    query,
    loadedAt,
    useCallback((signal, options) => reload(query, signal, options), [query, reload]),
    setQuery,
    onCommit,
  );
  const { poll, refreshing, loadedQuery } = control;
  useMonitoringPolling(async options => {
    if (!refreshing) await poll(options);
  }, loadedQuery.range, !editingRange);
  const buckets = useMemo(
    () => dashboardChartBuckets(loadedQuery.range, control.loadedAt),
    [loadedQuery.range, control.loadedAt],
  );

  const identity = { currentUserId, fallbackGroup: 'model' as const, userDimensionAvailable: true };
  return {
    ...control,
    buckets,
    hiddenSeries,
    setHiddenSeries,
    setEditingRange,
    changeRange: (range: DashboardRange) => {
      if (sameDashboardRange(range, query.range)) void control.refresh();
      else setQuery(current => ({ ...current, range }));
    },
    // Fluent reports a click on the already-selected option, which must not move the chart's time axis.
    // https://github.com/microsoft/fluentui/blob/6dee27b023a2d989f032b4adacb2135d336a67fb/packages/react-components/react-combobox/library/src/utils/useSelection.ts#L23-L26
    changeGroupBy: (group: keyof F & string) => {
      if (group !== query.groupBy) setQuery(current => ({ ...current, ...changeMonitoringGroupBy(current, group, identity) }));
    },
    setFilter: (key: keyof F & string, values: string[]) =>
      setQuery(current => ({ ...current, ...changeMonitoringFilter(current, key, values, identity) })),
  };
};
