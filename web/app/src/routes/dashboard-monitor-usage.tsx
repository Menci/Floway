import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

import type { GlobalError } from '../api/client';
import { dashboardChartBuckets, isResetRange, sameDashboardRange } from '../components/monitoring/dashboard-time';
import { MonitoringFilterFields } from '../components/monitoring/dimension-controls';
import { MonitoringDisplayOptionsMenu } from '../components/monitoring/display-options-menu';
import { changeMonitoringFilter, changeMonitoringGroupBy, scopeMonitoringIdentity } from '../components/monitoring/filter-state';
import { useResetUpstreamId } from '../components/monitoring/reset-cycle-picker';
import { MonitoringTimeRange } from '../components/monitoring/time-range';
import { useMonitoringPolling } from '../components/monitoring/use-poll';
import { SEARCH_BACKEND_LABEL_KEYS } from '../components/search/backend';
import { UsageChartSection } from '../components/usage/chart-section';
import { createUsageOverviewLoader, loadUsagePageData, singleUsageUpstream, type UsageOverviewLoader } from '../components/usage/data';
import { usageDimensions } from '../components/usage/dimensions';
import { UsageGrouping } from '../components/usage/grouping';
import { buildSearchChart } from '../components/usage/plot';
import { TokenUsageCharts } from '../components/usage/token-charts';
import type { UsageGroupBy, UsageMetric, UsageRange } from '../components/usage/types';
import { parseUsageUrlState, serializeUsageUrlState, type UsageUrlState } from '../components/usage/url-state';
import { useTranslation } from '../i18n/translation';
import { useUserPreferences } from '../stores/use-preferences';
import type { Route } from './+types/dashboard-monitor-usage';
import { requireDashboardUser } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import { useLocale } from '@floway-dev/web-i18n';
import { formatCount, useEntryRewrite } from '@floway-dev/web-lib';
import { PageHeader, EmptyStateLine, OutcomeMessageBar, PANEL_STACK_CLASS, Panel, ResourceListActions, useRefreshOnChange } from '@floway-dev/web-ui';

type LoaderData = Omit<Awaited<ReturnType<typeof loadUsagePageData>>, 'range'> & {
  currentUserId: string;
  loadOverview: UsageOverviewLoader;
  loadedAt: number;
  state: UsageUrlState;
};

export async function clientLoader({ request }: Route.ClientLoaderArgs): Promise<LoaderData> {
  const user = await requireDashboardUser();
  const parsed = parseUsageUrlState(new URL(request.url).searchParams);
  const scoped = scopeMonitoringIdentity(parsed.groupBy, parsed.filters, {
    currentUserId: String(user.id),
    fallbackGroup: 'model',
    userDimensionAvailable: true,
  });
  const loadedAt = Date.now();
  const loadOverview = createUsageOverviewLoader();
  const { range, ...data } = await loadUsagePageData(loadOverview, String(user.id), parsed.range, scoped.groupBy, scoped.filters, loadedAt, request.signal);
  return {
    ...data,
    loadOverview,
    currentUserId: String(user.id),
    loadedAt,
    state: { ...parsed, ...scoped, range },
  };
}

export const shouldRevalidate = revalidateOnPathnameChange;

export default function DashboardMonitorUsage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const [, setSearchParams] = useSearchParams();
  const rewrite = useEntryRewrite();
  const initialState = loaderData.state;
  const [query, setQuery] = useState(() => ({
    filters: initialState.filters,
    groupBy: initialState.groupBy,
    range: initialState.range,
  }));
  const [usage, setUsage] = useState(loaderData.usage);
  const [search, setSearch] = useState(loaderData.search);
  const [upstreams, setUpstreams] = useState(loaderData.upstreams);
  const [metric, setMetric] = useState<UsageMetric>(initialState.metric);
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(() => new Set(initialState.hidden));
  const [hiddenSearch, setHiddenSearch] = useState<Set<string>>(() => new Set(initialState.hiddenSearch));
  const [error, setError] = useState<GlobalError | null>(loaderData.error);
  const visibleUserIdsRef = useRef(loaderData.usage?.visibleUserIds ?? [Number(loaderData.currentUserId)]);
  const locale = useLocale();
  const { foldSmallSeries } = useUserPreferences();
  const identityContext = {
    currentUserId: loaderData.currentUserId,
    fallbackGroup: 'model' as const,
    userDimensionAvailable: true,
  };

  const reload = useCallback(async (signal: AbortSignal, { background, requestedAt }: { background: boolean; requestedAt: number }) => {
    if (!background) setError(null);
    const next = await loadUsagePageData(loaderData.loadOverview, loaderData.currentUserId, query.range, query.groupBy, query.filters, requestedAt, signal, visibleUserIdsRef.current);
    if (signal.aborted) return false;
    if (next.usage === null) {
      setError(next.error);
      return false;
    }
    setUsage(next.usage);
    visibleUserIdsRef.current = next.usage.visibleUserIds;
    setSearch(next.search);
    setUpstreams(next.upstreams);
    setError(next.error);
    return next.range === query.range ? true : { ...query, range: next.range };
  }, [loaderData.loadOverview, loaderData.currentUserId, query]);

  const onQueryCommit = useCallback((previous: typeof query, next: typeof query) => {
    if (previous.groupBy !== next.groupBy) setHiddenSeries(new Set());
  }, []);
  const { loadedAt, loadedQuery, poll, refresh, refreshing } = useRefreshOnChange(
    query,
    loaderData.loadedAt,
    reload,
    setQuery,
    onQueryCommit,
  );
  const resetUpstreamId = useResetUpstreamId(singleUsageUpstream(loadedQuery.filters), loadedQuery.range);
  const [editingRange, setEditingRange] = useState(false);
  const refreshingRef = useRef(refreshing);
  useEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);
  const pollIfIdle = useCallback(async (options: { background: boolean }) => {
    if (refreshingRef.current) return;
    await poll(options);
  }, [poll]);
  useMonitoringPolling(pollIfIdle, loadedQuery.range, !editingRange);

  const urlState = useMemo<UsageUrlState>(
    () => ({ ...loadedQuery, metric, hidden: [...hiddenSeries], hiddenSearch: [...hiddenSearch] }),
    [hiddenSearch, hiddenSeries, loadedQuery, metric],
  );
  useEffect(() => {
    setSearchParams(serializeUsageUrlState(urlState), rewrite);
  }, [rewrite, setSearchParams, urlState]);
  const addressOf = (patch: Partial<UsageUrlState>) => `?${serializeUsageUrlState({ ...urlState, ...patch })}`;

  const buckets = useMemo(() => dashboardChartBuckets(loadedQuery.range, loadedAt), [loadedAt, loadedQuery.range]);
  const availableDimensions = useMemo(() => usage === null ? null : usageDimensions({
    usage, upstreams,
    currentUserId: loaderData.currentUserId, t,
  }), [loaderData.currentUserId, t, upstreams, usage]);
  const searchChart = useMemo(
    () => search && buildSearchChart({
      search,
      range: loadedQuery.range,
      buckets,
      foldSmallSeries,
      hidden: hiddenSearch,
      otherLabel: t('charts.series.other'),
    }),
    [buckets, foldSmallSeries, hiddenSearch, loadedQuery.range, search, t],
  );
  // Recorded search traffic stays visible after the operator turns search off.
  // A failed fetch does not establish that there was no search traffic.
  const showSearch = !isResetRange(loadedQuery.range) && (searchChart === null || searchChart.entries.length > 0 || (searchChart.other?.members.length ?? 0) > 0);

  const changeGroupBy = (next: UsageGroupBy) => {
    if (next === query.groupBy) return;
    setQuery(current => ({
      ...current,
      ...changeMonitoringGroupBy(current, next, identityContext),
    }));
  };
  const changeRange = (next: UsageRange) => {
    if (sameDashboardRange(next, query.range)) {
      void refresh();
      return;
    }
    setQuery(current => ({ ...current, range: next }));
  };
  const setFilter = (key: UsageGroupBy, values: string[]) => setQuery(current => ({
    ...current,
    ...changeMonitoringFilter(current, key, values, identityContext),
  }));

  return <section className="dashboard-page">
    <PageHeader
      actions={<ResourceListActions appearance="subtle" onRefresh={() => void refresh()} refreshLabel={t('monitoring.usage.actions.refresh')} refreshing={refreshing} />}
      title={t('monitoring.usage.title')}
    />
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error.message}</OutcomeMessageBar>}

    <Panel className={`${PANEL_STACK_CLASS} min-w-0`}>
      <div className="flex items-end gap-3 min-w-0 flex-wrap">
        {availableDimensions && <UsageGrouping disabled={refreshing} dimensions={availableDimensions} groupBy={loadedQuery.groupBy} onChange={changeGroupBy} />}
        <div className="ml-auto flex-none max-w-full">
          <MonitoringTimeRange
            addressOf={range => addressOf({ range })}
            ariaLabel={t('monitoring.usage.range.label')}
            loadedAt={loadedAt}
            onChange={changeRange}
            onEditingChange={setEditingRange}
            range={loadedQuery.range}
            resetUpstreamId={resetUpstreamId}
          />
        </div>
      </div>
      {availableDimensions && <div className="flex items-end gap-3 min-w-0 flex-wrap">
        <MonitoringFilterFields
          disabled={refreshing}
          dimensions={availableDimensions}
          filters={loadedQuery.filters}
          groupBy={loadedQuery.groupBy}
          onFilterChange={setFilter}
          selectedLabel={count => t('monitoring.usage.filters.selected', { count })}
        />
      </div>}

      <TokenUsageCharts usage={usage} dimensions={availableDimensions} upstreams={upstreams} groupBy={loadedQuery.groupBy} range={loadedQuery.range}
        loadedAt={loadedAt} metric={metric} onMetricChange={setMetric} hidden={hiddenSeries} onHiddenChange={setHiddenSeries} title={null} />
    </Panel>

    {showSearch && <Panel className="min-w-0">
      {searchChart === null ? <EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine> : (
        <UsageChartSection
          actions={<MonitoringDisplayOptionsMenu showMergeModelVariants={false} />}
          chart={searchChart}
          detailsLabel={t('monitoring.usage.charts.search')}
          hidden={hiddenSearch}
          onHiddenChange={setHiddenSearch}
          other={searchChart.other}
          title={t('monitoring.usage.charts.searchWithBackend', {
            backend: searchChart.backends
              .map(id => SEARCH_BACKEND_LABEL_KEYS[id] === undefined ? id : t(SEARCH_BACKEND_LABEL_KEYS[id]))
              .join(', '),
          })}
          valueFormatter={value => formatCount(value, locale)}
        />
      )}
    </Panel>}
  </section>;
}
