import { useMemo } from 'react';

import { useTranslation } from '../../i18n/translation';
import { useUserPreferences } from '../../stores/use-preferences';
import { dashboardChartBuckets } from '../monitoring/dashboard-time';
import type { MonitoringDimension } from '../monitoring/dimension-controls';
import { MonitoringDisplayOptionsMenu } from '../monitoring/display-options-menu';
import { groupModelNames } from '../monitoring/model-grouping';
import { UsageChartSection } from './chart';
import { formatMetricValue } from './metrics';
import { buildTokenChart, summarizeUsage, usageRecordMetricWeight } from './plot';
import { SummaryMetrics } from './summary-metrics';
import type { DisplayUsageRecord, UsageGroupBy, UsageMetric, UsageOverviewResponse, UsageRange, UsageUpstream } from './types';
import { usageUpstreamDimensionValue } from '@floway-dev/gateway-contracts';
import { foldChartSeries, OTHER_SERIES_ID } from '@floway-dev/web-charts';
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
    const buckets = dashboardChartBuckets(range, loadedAt);
    const bucketKeys = new Set(buckets.map(bucket => bucket.key));
    const presentRawGroups = new Set(usage.series.map(record => record.group));

    const mergingModels = groupBy === 'model' && mergeModelVariants;
    let groupedRecords: DisplayUsageRecord[] = usage.series;
    let groupedItems: Array<{ id: string; label: string; members?: readonly string[] | undefined }>;
    const baselineWeights = new Map<string, number>();

    if (mergingModels) {
      const rawTotalWeights = new Map<string, number>();
      for (const record of usage.series) {
        if (!bucketKeys.has(record.bucket)) continue;
        rawTotalWeights.set(record.group, (rawTotalWeights.get(record.group) ?? 0) + usageRecordMetricWeight(record, 'total'));
      }
      const presentModels = usage.dimensionValues.models.filter(modelId => presentRawGroups.has(modelId));
      const grouped = groupModelNames(presentModels, rawTotalWeights);
      groupedRecords = usage.series.map(record => {
        const mapped = grouped.keyOf.get(record.group);
        if (mapped === undefined) throw new TypeError(`Usage overview series group is missing from dimension values: ${record.group}`);
        return mapped === record.group ? record : { ...record, group: mapped };
      });
      for (const [raw, weight] of rawTotalWeights) {
        const mapped = grouped.keyOf.get(raw);
        if (mapped !== undefined) baselineWeights.set(mapped, (baselineWeights.get(mapped) ?? 0) + weight);
      }
      groupedItems = grouped.groups.map(entry => ({ id: entry.id, label: entry.label, members: entry.members }));
    } else {
      for (const record of usage.series) {
        if (!bucketKeys.has(record.bucket)) continue;
        baselineWeights.set(record.group, (baselineWeights.get(record.group) ?? 0) + usageRecordMetricWeight(record, 'total'));
      }
      const knownGroups = new Set(selected.options.map(option => option.value));
      const missingGroup = [...presentRawGroups].find(group => !knownGroups.has(group));
      if (missingGroup !== undefined) {
        throw new TypeError(`Usage overview series group is missing from dimension values: ${missingGroup}`);
      }
      groupedItems = selected.options
        .filter(option => presentRawGroups.has(option.value))
        .map(option => ({ id: option.value, label: option.label }));
    }

    const activeWeights = metric === 'total' ? baselineWeights : new Map<string, number>();
    if (metric !== 'total') {
      for (const record of groupedRecords) {
        if (!bucketKeys.has(record.bucket)) continue;
        activeWeights.set(record.group, (activeWeights.get(record.group) ?? 0) + usageRecordMetricWeight(record, metric));
      }
    }

    const folded = foldChartSeries({
      items: groupedItems,
      baselineWeights,
      activeWeights,
      explicitHues: groupBy === 'upstream'
        ? new Map(upstreams.map(upstream => [usageUpstreamDimensionValue(upstream.id), upstream.hue]))
        : undefined,
      foldSmallSeries,
      hidden,
      otherLabel: t('charts.series.other'),
    });

    const plotRecords: DisplayUsageRecord[] = [];
    for (const record of groupedRecords) {
      if (folded.otherIds.has(record.group)) {
        if (!hidden.has(record.group)) plotRecords.push({ ...record, group: OTHER_SERIES_ID });
      } else {
        plotRecords.push(record);
      }
    }

    const chart = buildTokenChart({
      records: plotRecords,
      entries: folded.entries,
      metric,
      range,
      buckets,
      seriesWeights: activeWeights,
    });

    const summaryRecords = hidden.size === 0
      ? usage.total
      : groupedRecords.filter(record => !hidden.has(record.group));

    return {
      summary: summarizeUsage(summaryRecords),
      chart,
      other: folded.other,
    };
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
      chart={model.chart}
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
