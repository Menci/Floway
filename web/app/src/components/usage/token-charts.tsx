import { useMemo } from 'react';

import { useTranslation } from '../../i18n/translation';
import { useUserPreferences } from '../../stores/use-preferences';
import { dashboardChartBuckets } from '../monitoring/dashboard-time';
import type { MonitoringDimension } from '../monitoring/dimension-controls';
import { MonitoringDisplayOptionsMenu } from '../monitoring/display-options-menu';
import { UsageChartSection } from './chart';
import { formatMetricValue } from './metrics';
import { buildTokenChart } from './plot';
import { SummaryMetrics } from './summary-metrics';
import type { UsageGroupBy, UsageMetric, UsageOverviewResponse, UsageRange, UsageUpstream } from './types';
import { usageUpstreamDimensionValue } from '@floway-dev/gateway-contracts';
import { useLocale } from '@floway-dev/web-i18n';
import { EmptyStateLine } from '@floway-dev/web-ui';

export function TokenUsageCharts({ usage, dimensions, upstreams, groupBy, range, loadedAt, metric, onMetricChange, hidden, onHiddenChange, title }: {
  usage: UsageOverviewResponse | null;
  dimensions: readonly MonitoringDimension<UsageGroupBy>[] | null;
  upstreams: readonly UsageUpstream[];
  groupBy: UsageGroupBy;
  range: UsageRange;
  loadedAt: number;
  metric: UsageMetric;
  onMetricChange: (next: UsageMetric) => void;
  hidden: Set<string>;
  onHiddenChange: (next: Set<string>) => void;
  title: string | null;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const { foldSmallSeries, mergeModelVariants } = useUserPreferences();
  const selected = dimensions?.find(dimension => dimension.key === groupBy);
  if (dimensions !== null && selected === undefined) throw new RangeError(`Unknown Usage grouping dimension: ${groupBy}`);
  const model = useMemo(() => {
    if (usage === null || selected === undefined) return null;
    return buildTokenChart({
      records: usage.series,
      totals: usage.total,
      dimensionOptions: selected.options,
      metric,
      range,
      buckets: dashboardChartBuckets(range, loadedAt),
      mergeModels: groupBy === 'model' && mergeModelVariants,
      explicitHues: groupBy === 'upstream'
        ? new Map(upstreams.map(upstream => [usageUpstreamDimensionValue(upstream.id), upstream.hue]))
        : undefined,
      foldSmallSeries,
      hidden,
      otherLabel: t('charts.series.other'),
    });
  }, [foldSmallSeries, groupBy, hidden, loadedAt, mergeModelVariants, metric, range, selected, t, upstreams, usage]);

  if (model === null || selected === undefined) return <EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine>;
  return <>
    <UsageChartSection
      actions={
        <MonitoringDisplayOptionsMenu
          onMergeModelVariantsChange={() => onHiddenChange(new Set())}
          showMergeModelVariants={groupBy === 'model'}
        />
      }
      chart={model}
      detailsLabel={selected.groupLabel}
      hidden={hidden}
      onHiddenChange={onHiddenChange}
      other={model.other}
      title={title ?? selected.groupLabel}
      valueFormatter={value => formatMetricValue(value, metric, locale)}
    />
    <SummaryMetrics metric={metric} onMetricChange={onMetricChange} summary={model.summary} />
  </>;
}
