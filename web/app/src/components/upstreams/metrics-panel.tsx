import { useMemo, useState } from 'react';

import type { UpstreamRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { useUserPreferences } from '../../stores/use-preferences';
import { useUpstreamWebRegistration } from '../../upstreams';
import { CycleInterval } from '../monitoring/cycle-interval';
import { MonitoringFilterFields } from '../monitoring/dimension-controls';
import { changeMonitoringFilter, changeMonitoringGroupBy } from '../monitoring/filter-state';
import { MonitoringTimeRange } from '../monitoring/time-range';
import { UpstreamMetricsChartSection } from '../upstream-metrics/chart';
import { resolveUpstreamMetricDisplays } from '../upstream-metrics/display-name';
import { buildUpstreamMetricsChart } from '../upstream-metrics/plot';
import { usageDimensions } from '../usage/dimensions';
import { UsageGrouping } from '../usage/grouping';
import { TokenUsageCharts } from '../usage/token-charts';
import type { UsageMetric } from '../usage/types';
import type { UpstreamMetricsData, UpstreamMetricsQuery } from './metrics';
import { LinkedChartHoverProvider } from '@floway-dev/web-charts';
import { PANEL_INSET_CLASS, PANEL_STACK_CLASS } from '@floway-dev/web-ui';

export function UpstreamMetricsPanel({ data, record, busy, currentUserId, onQueryChange, onRangeEditingChange }: {
  data: UpstreamMetricsData;
  record: UpstreamRecord;
  busy: boolean;
  currentUserId: string;
  onQueryChange: (next: UpstreamMetricsQuery) => void;
  onRangeEditingChange: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const registration = useUpstreamWebRegistration(record.kind);
  const { query, loadedAt } = data;
  const identityContext = { currentUserId, fallbackGroup: 'model' as const, userDimensionAvailable: true };
  const preferences = useUserPreferences();
  const [metric, setMetric] = useState<UsageMetric>('total');
  const [hidden, setHidden] = useState(new Set<string>());
  const [groupWas, setGroupWas] = useState(query.groupBy);
  if (groupWas !== query.groupBy) { setGroupWas(query.groupBy); setHidden(new Set()); }
  const upstreams = useMemo(() => [record], [record]);
  const dimensions = useMemo(() => usageDimensions({ usage: data.usage, upstreams, currentUserId, t })
    .filter(dimension => dimension.key !== 'upstream'), [currentUserId, data.usage, t, upstreams]);
  const chart = useMemo(() => {
    return {
      ...buildUpstreamMetricsChart(
        resolveUpstreamMetricDisplays(record, data.metrics.records, t, { quotaDisplay: preferences.quotaDisplay }, registration),
        record,
      ), title: t('monitoring.upstreams.tabs.metrics'),
    };
  }, [data.metrics, preferences.quotaDisplay, record, registration, t]);
  return <LinkedChartHoverProvider><div className={`${PANEL_INSET_CLASS} ${PANEL_STACK_CLASS} min-w-0`} id={`upstream-metrics-${encodeURIComponent(record.id)}`}>
    <CycleInterval loadedAt={loadedAt} range={query.range} />
    <div className="flex items-end gap-3 min-w-0 flex-wrap">
      <UsageGrouping disabled={busy} dimensions={dimensions} groupBy={query.groupBy} onChange={groupBy => onQueryChange({ ...query, ...changeMonitoringGroupBy(query, groupBy, identityContext) })} />
      <MonitoringFilterFields disabled={busy} dimensions={dimensions} filters={query.filters} groupBy={query.groupBy}
        onFilterChange={(key, values) => onQueryChange({ ...query, ...changeMonitoringFilter(query, key, values, identityContext) })}
        selectedLabel={count => t('monitoring.usage.filters.selected', { count })} />
      <MonitoringTimeRange disabled={busy} addressOf={null} ariaLabel={t('monitoring.usage.range.label')} loadedAt={loadedAt}
        onChange={range => onQueryChange({ ...query, range })} onEditingChange={onRangeEditingChange} range={query.range} resetUpstreamId={record.id} />
    </div>
    <TokenUsageCharts usage={data.usage} dimensions={dimensions} upstreams={upstreams} groupBy={query.groupBy} range={query.range} loadedAt={loadedAt}
      metric={metric} onMetricChange={setMetric} hidden={hidden} onHiddenChange={setHidden} title={t('monitoring.upstreams.tabs.usage')} />
    <UpstreamMetricsChartSection key={record.id} chart={chart} start={data.metrics.start} end={Math.min(data.metrics.end, loadedAt)} />
  </div></LinkedChartHoverProvider>;
}
