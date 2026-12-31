import type { ChartProps } from '@fluentui/react-charts';

import type { ChartBucket } from '../monitoring/dashboard-time';
import {
  comparePerformanceKeyGroup,
  performanceValue,
  resolvePerformanceGroup,
  type PerformanceDisplayRecord,
  type PerformanceGroupBy,
  type PerformanceLabels,
  type PerformanceMetric,
  type PerformancePercentile,
  type PerformanceRange,
} from './overview';
import {
  hueForSeriesSlot,
  lineSeries,
  withUniqueSeriesLegends,
  type ChartSeries,
} from '@floway-dev/web-charts';

export interface PerformanceChartPointDetails {
  outputSpeed: number | null;
  ttft: number | null;
}

export interface PerformancePlot {
  data: ChartProps;
  details: Map<number, Map<string, PerformanceChartPointDetails>>;
  entries: ChartSeries[];
  weights: Map<string, number>;
  buckets: ChartBucket[];
  range: PerformanceRange;
  metric: PerformanceMetric;
}

export const buildPerformanceChart = (
  records: PerformanceDisplayRecord[],
  metric: PerformanceMetric,
  percentile: PerformancePercentile,
  groupBy: PerformanceGroupBy,
  labels: PerformanceLabels,
  buckets: ChartBucket[],
  range: PerformanceRange,
  prebuiltEntries?: ChartSeries[],
  prebuiltWeights?: Map<string, number>,
): PerformancePlot => {
  const entries = prebuiltEntries ?? (() => {
    const uniqueGroups = [...new Set(records.map(record => record.group))];
    const groups = groupBy === 'keyId'
      ? uniqueGroups.toSorted((left, right) => comparePerformanceKeyGroup(left, right, labels.keys))
      : uniqueGroups.sort();
    return withUniqueSeriesLegends(groups.map((group, slot) => ({
      id: group,
      label: resolvePerformanceGroup(group, groupBy, labels),
      hue: groupBy === 'upstream'
        ? labels.upstreamHues.get(group) ?? hueForSeriesSlot(slot)
        : hueForSeriesSlot(slot),
    })));
  })();
  const values = new Map(records.map(record => [`${record.bucket}\0${record.group}`, record]));
  const weights = prebuiltWeights ?? new Map(entries.map(entry => [
    entry.id,
    buckets.reduce((sum, bucket) => {
      const record = values.get(`${bucket.key}\0${entry.id}`);
      return record === undefined ? sum : sum + (metric === 'ttft' ? record.ttftSamples : record.tpotSamples);
    }, 0),
  ]));
  return {
    entries,
    weights,
    buckets,
    details: new Map(buckets.map(bucket => [
      bucket.date.getTime(),
      new Map(entries.flatMap(entry => {
        const record = values.get(`${bucket.key}\0${entry.id}`);
        return record ? [[entry.id, {
          outputSpeed: performanceValue(record, 'tokPerSec', percentile),
          ttft: performanceValue(record, 'ttft', percentile),
        }] as const] : [];
      })),
    ])),
    range,
    metric,
    data: {
      chartTitle: '',
      lineChartData: entries.flatMap(entry => {
        const data = buckets.flatMap(bucket => {
          const record = values.get(`${bucket.key}\0${entry.id}`);
          const y = record ? performanceValue(record, metric, percentile) : null;
          return y === null || y <= 0 ? [] : [{ x: bucket.date, y, markerSize: 3 }];
        });
        return data.length ? [lineSeries(entry, data)] : [];
      }),
    },
  };
};
