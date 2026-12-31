import type { ChartProps } from '@fluentui/react-charts';

import type { ChartBucket } from '../monitoring/dashboard-time';
import { metricConfig, summaryFieldForMetric } from './metrics';
import type { DisplayUsageRecord, SearchChartModel, SearchUsageResponse, TokenChartModel, TokenCounters, TokenSummary, UsageMetric, UsageRange } from './types';
import { compareApiKeysByName, parseMetricsHour } from '@floway-dev/gateway-contracts';
import type { DecimalString } from '@floway-dev/pricing';
import { areaSeries, foldChartSeries, hueForSeriesSlot, lineSeries, OTHER_SERIES_ID, withUniqueSeriesLegends, type ChartSeries } from '@floway-dev/web-charts';
import { decimalStringToPlottableNumber, sumDecimalStrings } from '@floway-dev/web-lib';
import type { MultiselectOption } from '@floway-dev/web-ui';

export const buildTokenChart = ({
  records,
  entries: prebuiltEntries,
  dimensionOptions,
  metric,
  range,
  buckets,
  seriesWeights,
}: {
  records: DisplayUsageRecord[];
  entries?: ChartSeries[] | undefined;
  dimensionOptions?: readonly MultiselectOption[] | undefined;
  metric: UsageMetric;
  range: UsageRange;
  buckets: ChartBucket[];
  seriesWeights?: ReadonlyMap<string, number> | undefined;
}): TokenChartModel => {
  const { values, details } = aggregateTokenRecords(records, metric, buckets);
  const entries = prebuiltEntries ?? (() => {
    const options = dimensionOptions ?? [];
    const presentGroups = new Set(records.map(record => record.group));
    const knownGroups = new Set(options.map(option => option.value));
    const missingGroup = [...presentGroups].find(group => !knownGroups.has(group));
    if (missingGroup !== undefined) {
      throw new TypeError(`Usage overview series group is missing from dimension values: ${missingGroup}`);
    }
    return withUniqueSeriesLegends(options
      .filter(option => presentGroups.has(option.value))
      .map((option, slot) => ({
        id: option.value,
        label: option.label,
        hue: hueForSeriesSlot(slot),
      })));
  })();

  const isPercent = metricConfig[metric].kind === 'percent';
  const series = entries
    .map(entry => ({
      entry,
      data: buckets.map(bucket => {
        const bucketValues = values.get(bucket.key)!;
        return bucketValues.has(entry.id) ? bucketValues.get(entry.id)! : (isPercent ? null : 0);
      }),
    }))
    .filter(({ data, entry }) =>
      isPercent
        ? data.some(value => value !== null)
        : data.some(value => value !== null && value > 0) || hasRequests(details, entry.id));

  return {
    entries,
    weights: seriesWeights !== undefined
      ? new Map(entries.map(entry => [entry.id, seriesWeights.get(entry.id) ?? 0]))
      : tokenSeriesWeights(entries, buckets, values, details, isPercent),
    buckets,
    details,
    kind: 'token',
    range,
    plot: isPercent
      ? { form: 'line', data: lineChartData(buckets, series) }
      : { form: 'area', data: areaChartData(buckets, series) },
  };
};

// Cached rate is cacheRead / prompt, so prompt tokens weigh a percent metric
// by its true denominator rather than by request count.
export const usageRecordMetricWeight = (record: DisplayUsageRecord, metric: UsageMetric): number => {
  if (metric === 'requests') return record.requests;
  const counters = countersForRecord(record);
  if (metricConfig[metric].kind === 'percent') return decimalStringToPlottableNumber(summarizeCounters(counters).prompt);
  return plottableMetricValue(counters, metric) ?? 0;
};

const tokenSeriesWeights = (
  entries: readonly ChartSeries[],
  buckets: readonly ChartBucket[],
  values: ReadonlyMap<string, ReadonlyMap<string, number | null>>,
  details: ReadonlyMap<string, ReadonlyMap<string, TokenCounters>>,
  isPercent: boolean,
): Map<string, number> => new Map(entries.map(entry => [entry.id, buckets.reduce((sum, bucket) => {
  if (!isPercent) return sum + (values.get(bucket.key)!.get(entry.id) ?? 0);
  const detail = details.get(bucket.key)!.get(entry.id);
  return sum + (detail === undefined ? 0 : decimalStringToPlottableNumber(summarizeCounters(detail).prompt));
}, 0)]));

type PlottedSeries = Array<{ entry: ChartSeries; data: Array<number | null> }>;

// A null bucket is not the reading zero, so its point is left out and the curve
// bridges the gap instead of dipping through it.
const seriesPoints = (
  buckets: ChartBucket[],
  values: Array<number | null>,
  marker?: { markerSize: number },
) => values.flatMap((value, index) => value === null ? [] : [{
  ...marker,
  x: buckets[index]!.date,
  y: value,
  xAxisCalloutData: buckets[index]!.label,
  yAxisCalloutData: String(value),
}]);

const lineChartData = (buckets: ChartBucket[], series: PlottedSeries): ChartProps => ({
  chartTitle: '',
  lineChartData: series.map(({ entry, data }) => lineSeries(entry, seriesPoints(buckets, data, { markerSize: 4 }))),
});

const areaChartData = (buckets: ChartBucket[], series: PlottedSeries): ChartProps => ({
  chartTitle: '',
  pointOptions: { r: 2, strokeWidth: 1.25 },
  lineChartData: series.map(({ entry, data }) => areaSeries(entry, seriesPoints(buckets, data))),
});

export const buildSearchChart = ({
  search,
  range,
  buckets,
  foldSmallSeries,
  hidden,
  otherLabel,
}: {
  search: SearchUsageResponse;
  range: UsageRange;
  buckets: ChartBucket[];
  foldSmallSeries: boolean;
  hidden: ReadonlySet<string>;
  otherLabel: string;
}): SearchChartModel => {
  const groups = new Map<string, Map<string, number>>();
  const presentGroups = new Set<string>();
  const backends = new Set<string>();
  const meta = new Map<string, { name: string | undefined; createdAt: string | undefined }>();
  for (const key of search.keys) meta.set(key.id, { name: key.name, createdAt: key.createdAt });

  // Not gated on the configured backend: that would erase the history of every
  // backend since switched away from, and hide the panel once search is off.
  for (const record of search.records) {
    const hour = parseMetricsHour(record.hour);
    const bucket = buckets.find(({ start, end }) => start <= hour && hour < end)?.key;
    if (bucket === undefined) continue;
    backends.add(record.backend);
    presentGroups.add(record.keyId);
    meta.set(record.keyId, {
      name: record.keyName ?? meta.get(record.keyId)?.name,
      createdAt: record.keyCreatedAt ?? meta.get(record.keyId)?.createdAt,
    });
    const bucketValues = groups.get(record.keyId) ?? new Map<string, number>();
    bucketValues.set(bucket, (bucketValues.get(bucket) ?? 0) + record.requests);
    groups.set(record.keyId, bucketValues);
  }

  const allWeights = new Map([...groups.entries()].map(([id, bucketValues]) => [
    id,
    [...bucketValues.values()].reduce((sum, value) => sum + value, 0),
  ]));
  const orderedKnownIds = search.keys.filter(key => presentGroups.has(key.id)).map(key => key.id);
  const knownSet = new Set(orderedKnownIds);
  const extraIds = [...presentGroups]
    .filter(id => !knownSet.has(id))
    .sort((left, right) => compareApiKeysByName(
      { id: left, name: meta.get(left)?.name ?? left.slice(0, 8) },
      { id: right, name: meta.get(right)?.name ?? right.slice(0, 8) },
    ));
  const items = [...orderedKnownIds, ...extraIds].map(id => ({
    id,
    label: meta.get(id)?.name ?? id.slice(0, 8),
  }));

  const folded = foldChartSeries({
    items,
    baselineWeights: allWeights,
    foldSmallSeries,
    hidden,
    otherLabel,
  });
  const weights = new Map<string, number>();
  for (const entry of folded.entries) {
    if (entry.id !== OTHER_SERIES_ID) weights.set(entry.id, allWeights.get(entry.id) ?? 0);
  }
  if (folded.hasVisibleOther) {
    const otherBuckets = new Map<string, number>();
    let otherWeight = 0;
    for (const id of folded.otherIds) {
      if (hidden.has(id)) continue;
      const memberBuckets = groups.get(id);
      if (memberBuckets === undefined) continue;
      for (const [bucket, count] of memberBuckets) {
        otherBuckets.set(bucket, (otherBuckets.get(bucket) ?? 0) + count);
        otherWeight += count;
      }
    }
    groups.set(OTHER_SERIES_ID, otherBuckets);
    weights.set(OTHER_SERIES_ID, otherWeight);
  }

  return {
    entries: folded.entries,
    weights,
    buckets,
    kind: 'search',
    backends: [...backends].sort(),
    range,
    other: folded.other,
    plot: {
      form: 'area',
      data: areaChartData(buckets, folded.entries.map(entry => ({
        entry,
        data: buckets.map(bucket => groups.get(entry.id)!.get(bucket.key) ?? 0),
      }))),
    },
  };
};

const aggregateTokenRecords = (
  records: DisplayUsageRecord[],
  metric: UsageMetric,
  buckets: ChartBucket[],
) => {
  const values = new Map<string, Map<string, number | null>>();
  const details = new Map<string, Map<string, TokenCounters>>();
  for (const bucket of buckets) {
    values.set(bucket.key, new Map());
    details.set(bucket.key, new Map());
  }

  for (const record of records) {
    const bucket = record.bucket;
    const bucketValues = values.get(bucket);
    const bucketDetails = details.get(bucket);
    if (bucketValues === undefined || bucketDetails === undefined) continue;

    const group = record.group;
    const detail = bucketDetails.get(group) ?? emptyCounters();
    addRecordToCounters(detail, record);
    bucketDetails.set(group, detail);

    if (metricConfig[metric].kind !== 'percent') {
      const value = plottableMetricValue(countersForRecord(record), metric);
      if (value !== null) {
        bucketValues.set(group, (bucketValues.get(group) ?? 0) + value);
      } else if (!bucketValues.has(group)) {
        bucketValues.set(group, null);
      }
    }
  }

  if (metricConfig[metric].kind === 'percent') {
    for (const [bucket, bucketDetails] of details) {
      const bucketValues = values.get(bucket)!;
      for (const [group, detail] of bucketDetails) {
        bucketValues.set(group, plottableMetricValue(detail, metric));
      }
    }
  }

  return { values, details };
};

export const summarizeUsage = (records: DisplayUsageRecord[]): TokenSummary => {
  const counters = emptyCounters();
  for (const record of records) addRecordToCounters(counters, record);
  return summarizeCounters(counters);
};

export const summarizeCounters = (counters: TokenCounters): TokenSummary => {
  const prompt = sumDecimalStrings(counters.input, counters.cacheRead, counters.cacheCreation, counters.inputImage);
  return {
    requests: counters.requests,
    cost: counters.cost,
    cacheRead: counters.cacheRead,
    cacheCreation: counters.cacheCreation,
    prompt,
    output: sumDecimalStrings(counters.output, counters.outputImage),
    total: sumDecimalStrings(counters.input, counters.output, counters.cacheRead, counters.cacheCreation, counters.inputImage, counters.outputImage),
    prefill: sumDecimalStrings(counters.input, counters.cacheCreation, counters.inputImage),
    cachedRate: percentOf(counters.cacheRead, prompt),
  };
};

// Ratios divide one aggregate by another, so both sides convert to plottable
// numbers first; the division has no precision to protect.
const percentOf = (numerator: DecimalString, denominator: DecimalString): number | null => {
  const bottom = decimalStringToPlottableNumber(denominator);
  return bottom > 0 ? (decimalStringToPlottableNumber(numerator) / bottom) * 100 : null;
};

const addRecordToCounters = (counters: TokenCounters, record: DisplayUsageRecord) => {
  counters.requests += record.requests;
  if (record.cost !== null) counters.cost = sumDecimalStrings(counters.cost ?? '0', record.cost);
  counters.input = sumDecimalStrings(counters.input, record.metrics.input_tokens ?? '0');
  counters.output = sumDecimalStrings(counters.output, record.metrics.output_tokens ?? '0');
  counters.cacheRead = sumDecimalStrings(counters.cacheRead, record.metrics.input_cache_read_tokens ?? '0');
  counters.cacheCreation = sumDecimalStrings(counters.cacheCreation, record.metrics.input_cache_write_tokens ?? '0', record.metrics.input_cache_write_1h_tokens ?? '0');
  counters.inputImage = sumDecimalStrings(counters.inputImage, record.metrics.input_image_tokens ?? '0');
  counters.outputImage = sumDecimalStrings(counters.outputImage, record.metrics.output_image_tokens ?? '0');
};

const emptyCounters = (): TokenCounters => ({
  requests: 0,
  cost: null,
  input: '0',
  output: '0',
  cacheRead: '0',
  cacheCreation: '0',
  inputImage: '0',
  outputImage: '0',
});

const countersForRecord = (record: DisplayUsageRecord): TokenCounters => {
  const counters = emptyCounters();
  addRecordToCounters(counters, record);
  return counters;
};

// Plot values cross into floating point exactly here, at the axis boundary.
const plottableMetricValue = (counters: TokenCounters, metric: UsageMetric): number | null => {
  const value = summarizeCounters(counters)[summaryFieldForMetric[metric]];
  if (value === null) return null;
  return typeof value === 'number' ? value : decimalStringToPlottableNumber(value);
};

const hasRequests = (details: Map<string, Map<string, TokenCounters>>, id: string): boolean => {
  for (const bucket of details.values()) {
    if ((bucket.get(id)?.requests ?? 0) > 0) return true;
  }
  return false;
};
