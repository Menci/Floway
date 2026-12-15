import type { ChartProps } from '@fluentui/react-charts';

import type { ChartBucket } from '../monitoring/dashboard-time';
import {
  performanceValue,
  resolvePerformanceGroup,
  type PerformanceDisplayRecord,
  type PerformanceGroupBy,
  type PerformanceMetric,
  type PerformanceLabels,
  type PerformancePercentile,
  type PerformanceRange,
} from './overview';
import { compareApiKeysByName } from '@floway-dev/gateway-contracts';
import { hueForSeriesSlot, lineSeries, OTHER_SERIES_ID, type ChartSeries, type SeriesLegendEntry, withUniqueSeriesLegends } from '@floway-dev/web-charts';

export interface PerformanceChartPointDetails { outputSpeed: number | null; ttft: number | null }
export interface PerformancePlot {
  data: ChartProps;
  details: Map<number, Map<string, PerformanceChartPointDetails>>;
  entries: ChartSeries[];
  weights: Map<string, number>;
  buckets: ChartBucket[];
  range: PerformanceRange;
  metric: PerformanceMetric;
}

export interface PerformanceChartOptions {
  seriesByGroup: ReadonlyMap<string, SeriesLegendEntry>;
}

export const buildPerformanceChart = (
  records: PerformanceDisplayRecord[],
  metric: PerformanceMetric,
  percentile: PerformancePercentile,
  groupBy: PerformanceGroupBy,
  labels: PerformanceLabels,
  buckets: ChartBucket[],
  range: PerformanceRange,
  options?: PerformanceChartOptions,
): PerformancePlot => {
  const uniqueGroups = [...new Set(records.map(record => record.group))];
  const groups = groupBy === 'keyId'
    ? uniqueGroups.toSorted((left, right) => {
        if (left === OTHER_SERIES_ID) return 1;
        if (right === OTHER_SERIES_ID) return -1;
        return compareApiKeysByName(
          { id: left, name: resolvePerformanceGroup(left, 'keyId', labels) },
          { id: right, name: resolvePerformanceGroup(right, 'keyId', labels) },
        );
      })
    : uniqueGroups.sort();
  const entries = withUniqueSeriesLegends(groups.map((group, slot) => {
    if (options !== undefined) {
      const provided = options.seriesByGroup.get(group);
      if (provided === undefined) throw new TypeError(`Performance chart series metadata is missing for group: ${group}`);
      return provided;
    }
    return {
      id: group,
      label: resolvePerformanceGroup(group, groupBy, labels),
      hue: groupBy === 'upstream'
        ? labels.upstreamHues.get(group) ?? hueForSeriesSlot(slot)
        : hueForSeriesSlot(slot),
    };
  }));
  const values = new Map(records.map(record => [
    `${record.bucket}\0${record.group}`,
    record,
  ]));
  const weights = new Map(entries.map(entry => [
    entry.id,
    buckets.reduce((sum, bucket) => {
      const record = values.get(`${bucket.key}\0${entry.id}`);
      if (record === undefined) return sum;
      return sum + (metric === 'ttft' ? record.ttftSamples : record.tpotSamples);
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
          const value = values.get(`${bucket.key}\0${entry.id}`);
          const y = value ? performanceValue(value, metric, percentile) : null;
          return y === null || y <= 0 ? [] : [{ x: bucket.date, y }];
        });
        return data.length ? [lineSeries(entry, data.map(point => ({ ...point, markerSize: 3 })))] : [];
      }),
    },
  };
};
