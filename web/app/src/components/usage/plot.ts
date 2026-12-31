import type { ChartProps } from '@fluentui/react-charts';

import type { ChartBucket } from '../monitoring/dashboard-time';
import { groupModelNames } from '../monitoring/model-grouping';
import { summaryFieldForMetric } from './metrics';
import type { DisplayUsageRecord, SearchChartModel, SearchUsageResponse, TokenChartModel, TokenCounters, TokenSummary, UsageMetric, UsageRange } from './types';
import { compareApiKeysByName, parseMetricsHour } from '@floway-dev/gateway-contracts';
import type { DecimalString } from '@floway-dev/pricing';
import { areaSeries, foldChartSeries, lineSeries, OTHER_SERIES_ID, type ChartSeries } from '@floway-dev/web-charts';
import { decimalStringToPlottableNumber, sumDecimalStrings } from '@floway-dev/web-lib';
import type { MultiselectOption } from '@floway-dev/web-ui';

export const buildTokenChart = ({
  records, totals, dimensionOptions, metric, range, buckets, mergeModels, explicitHues, foldSmallSeries, hidden, otherLabel,
}: {
  records: DisplayUsageRecord[];
  totals: DisplayUsageRecord[];
  dimensionOptions: readonly MultiselectOption[];
  metric: UsageMetric;
  range: UsageRange;
  buckets: ChartBucket[];
  mergeModels: boolean;
  explicitHues?: ReadonlyMap<string, number> | undefined;
  foldSmallSeries: boolean;
  hidden: ReadonlySet<string>;
  otherLabel: string;
}): TokenChartModel => {
  const present = new Set(records.map(record => record.group));
  const options = dimensionOptions.filter(option => present.has(option.value));
  const known = new Set(options.map(option => option.value));
  for (const group of present) {
    if (!known.has(group)) throw new TypeError(`Usage overview series group is missing from dimension values: ${group}`);
  }

  const details = new Map(buckets.map(bucket => [bucket.key, new Map<string, TokenCounters>()]));
  const rawWeights = new Map<string, number>();
  const addWeight = (weights: Map<string, number>, id: string, value: number) =>
    weights.set(id, (weights.get(id) ?? 0) + value);
  const prepared: Array<{ record: DisplayUsageRecord; value: number | null }> = [];
  for (const record of records) {
    if (!details.has(record.bucket)) continue;
    const counters = emptyCounters();
    addRecordToCounters(counters, record);
    const summary = summarizeCounters(counters);
    addWeight(rawWeights, record.group, decimalStringToPlottableNumber(summary.total));
    // Hit rates are weighted by prompt volume and divided after folding.
    const value = metric === 'cachedRate' ? decimalStringToPlottableNumber(summary.prompt) : plottableMetricValue(summary, metric);
    prepared.push({ record, value });
  }

  const models = mergeModels ? groupModelNames([...known], rawWeights) : undefined;
  const groupOf = (group: string) => models ? models.keyOf.get(group)! : group;
  const baseline = models ? new Map<string, number>() : rawWeights;
  if (models) {
    for (const [id, weight] of rawWeights) addWeight(baseline, groupOf(id), weight);
  }
  const active = metric === 'total' ? baseline : new Map<string, number>();
  if (active !== baseline) {
    for (const { record, value } of prepared) addWeight(active, groupOf(record.group), value ?? 0);
  }
  const { entries, other, otherIds } = foldChartSeries({
    items: models?.groups ?? options.map(({ value, label }) => ({ id: value, label })),
    baselineWeights: baseline,
    activeWeights: active,
    explicitHues,
    foldSmallSeries,
    hidden,
    otherLabel,
  });

  const values = new Map(buckets.map(bucket => [bucket.key, new Map<string, number | null>()]));
  const isPercent = metric === 'cachedRate';
  for (const { record, value } of prepared) {
    const id = groupOf(record.group);
    const folded = otherIds.has(id);
    if (folded && hidden.has(id)) continue;
    const group = folded ? OTHER_SERIES_ID : id;
    const bucket = details.get(record.bucket)!;
    const counters = bucket.get(group) ?? emptyCounters();
    addRecordToCounters(counters, record);
    bucket.set(group, counters);
    if (isPercent) continue;
    const points = values.get(record.bucket)!;
    if (value !== null) points.set(group, (points.get(group) ?? 0) + value);
    else if (!points.has(group)) points.set(group, null);
  }

  const series = entries.map(entry => ({
    entry,
    data: buckets.map(({ key }) => {
      if (isPercent) {
        const counters = details.get(key)!.get(entry.id);
        return counters ? summarizeCounters(counters).cachedRate : null;
      }
      const points = values.get(key)!;
      return points.has(entry.id) ? points.get(entry.id)! : 0;
    }),
  })).filter(({ data, entry }) => isPercent
    ? data.some(value => value !== null)
    : data.some(value => value !== null && value > 0) || hasRequests(details, entry.id));

  return {
    entries,
    other,
    weights: new Map(entries.map(entry => [entry.id, active.get(entry.id) ?? 0])),
    buckets,
    details,
    kind: 'token',
    range,
    summary: summarizeUsage(hidden.size ? records.filter(record => !hidden.has(groupOf(record.group))) : totals),
    plot: isPercent
      ? { form: 'line', data: lineChartData(buckets, series) }
      : { form: 'area', data: areaChartData(buckets, series) },
  };
};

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

const summarizeUsage = (records: DisplayUsageRecord[]): TokenSummary => {
  const counters = emptyCounters();
  for (const record of records) addRecordToCounters(counters, record);
  return summarizeCounters(counters);
};

export const summarizeCounters = (counters: TokenCounters): TokenSummary => {
  const prefill = sumDecimalStrings(counters.input, counters.cacheCreation, counters.inputImage);
  const prompt = sumDecimalStrings(prefill, counters.cacheRead);
  const output = sumDecimalStrings(counters.output, counters.outputImage);
  return {
    requests: counters.requests,
    cost: counters.cost,
    cacheRead: counters.cacheRead,
    cacheCreation: counters.cacheCreation,
    prompt,
    output,
    total: sumDecimalStrings(prompt, output),
    prefill,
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

// Plot values cross into floating point exactly here, at the axis boundary.
const plottableMetricValue = (summary: TokenSummary, metric: UsageMetric): number | null => {
  const value = summary[summaryFieldForMetric(metric)];
  if (value === null) return null;
  return typeof value === 'number' ? value : decimalStringToPlottableNumber(value);
};

const hasRequests = (details: Map<string, Map<string, TokenCounters>>, id: string): boolean => {
  for (const bucket of details.values()) {
    if ((bucket.get(id)?.requests ?? 0) > 0) return true;
  }
  return false;
};
