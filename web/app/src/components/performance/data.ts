import { api, callApi, type ApiResult } from '../../api/client';
import { dashboardFixedRangeQuery, type ChartBucket } from '../monitoring/dashboard-time';
import { groupModelNames } from '../monitoring/model-grouping';
import { canContinueMonitoringSnapshot, mergeMonitoringSnapshot, sameMonitoringBucketGrid, sameMonitoringScope } from '../monitoring/snapshot';
import {
  resolvePerformanceGroup,
  type PerformanceDisplayRecord,
  type PerformanceFilters,
  type PerformanceGroupBy,
  type PerformanceLabels,
  type PerformanceMetric,
  type PerformanceOverviewView,
  type PerformanceRange,
} from './overview';
import {
  compareApiKeysByName,
  type HistogramBucket,
  percentileFromBuckets,
  type PerformanceSlice,
  type PerformanceSliceRow,
  type PerformanceSlicesResponse,
  sortApiKeyIdsByName,
  sortApiKeysByName,
} from '@floway-dev/gateway-contracts';
import { type ChartSectionOther, OTHER_SERIES_COLOR, OTHER_SERIES_ID, otherSeriesGroup, partitionSeriesForOther, type SeriesLegendEntry, stableSeriesHues } from '@floway-dev/web-charts';

export type PerformanceQuery = { range: PerformanceRange; groupBy: PerformanceGroupBy; filters: PerformanceFilters };

export const buildPerformanceQuery = (query: PerformanceQuery, dimension: PerformanceGroupBy, now: number) => ({
  ...dashboardFixedRangeQuery(query.range, now),
  format: 'buckets' as const, group_by: query.groupBy, dimension,
  filter_model: query.filters.model, filter_upstream: query.filters.upstream, filter_operation: query.filters.operation,
  filter_runtime_location: query.filters.runtimeLocation, filter_user_id: query.filters.userId, filter_key_id: query.filters.keyId,
});
type WindowQuery = ReturnType<typeof buildPerformanceQuery>;

type Counters = Omit<PerformanceSliceRow, 'ttft' | 'tpot'>;
type DecodedRow = Counters & { ttft: HistogramBucket[]; tpot: HistogramBucket[] };
type DecodedSlice = Omit<PerformanceSlice, 'rows' | 'total'> & { rows: DecodedRow[]; total?: DecodedRow };
type Snapshot = Omit<PerformanceSlicesResponse, 'edges' | 'buckets'> & { buckets: DecodedSlice[] };
export type PerformanceDataset = { request: WindowQuery; snapshot: Snapshot; loadedAt: number };

const decode = ({ edges, buckets, ...rest }: PerformanceSlicesResponse): Snapshot => {
  const counts = (cells: PerformanceSliceRow['ttft'], bounds: PerformanceSlicesResponse['edges']['ttft_ms']): HistogramBucket[] =>
    cells.map(([index, count]) => {
      const [lower, upper] = bounds[index]!;
      return { lower, upper, count };
    });
  const decodeRow = ({ ttft, tpot, ...values }: PerformanceSliceRow): DecodedRow => ({
    ...values, ttft: counts(ttft, edges.ttft_ms), tpot: counts(tpot, edges.tpot_us),
  });
  return {
    ...rest,
    buckets: buckets.map(({ rows, total, ...fields }) => ({
      ...fields, rows: rows.map(decodeRow), ...(total === undefined ? {} : { total: decodeRow(total) }),
    })),
  };
};

const queryKey = ({ start: _start, end: _end, ...query }: WindowQuery): string =>
  JSON.stringify(Object.fromEntries(Object.entries(query).map(([field, value]) => [
    field, Array.isArray(value) ? [...new Set(value)].sort() : value,
  ])));

const reusable = (previous: PerformanceDataset | undefined, request: WindowQuery): previous is PerformanceDataset =>
  previous !== undefined && queryKey(previous.request) === queryKey(request)
  && sameMonitoringBucketGrid(previous.request, request)
  && canContinueMonitoringSnapshot(previous.snapshot, request);

const fetchDataset = async (request: WindowQuery, now: number, previous?: PerformanceDataset): Promise<ApiResult<PerformanceDataset>> => {
  const query = previous === undefined ? request : { ...request, cursor: previous.snapshot.cursor };
  const result = await callApi(() => api.api.performance.overview.$get({ query }));
  if (result.error) return result;
  if (!('edges' in result.data)) throw new Error('Expected Performance histogram slices');
  if (previous !== undefined && !result.data.reset && !sameMonitoringScope(result.data.scope, previous.snapshot.scope)) {
    return await fetchDataset(request, now);
  }
  return { data: { request, snapshot: mergeMonitoringSnapshot(previous?.snapshot, decode(result.data), request.start), loadedAt: now } };
};

export const createPerformanceLoader = (initial?: PerformanceDataset) => {
  const cached = new Map<PerformanceGroupBy, PerformanceDataset>();
  const pending = new Map<PerformanceGroupBy, { key: string; promise: Promise<ApiResult<PerformanceDataset>> }>();
  if (initial !== undefined) cached.set(initial.request.dimension, initial);
  const cachedFor = (dimension: PerformanceGroupBy, scopeKey: string | undefined) => {
    const dataset = cached.get(dimension);
    return scopeKey === undefined || (dataset !== undefined && JSON.stringify(dataset.snapshot.scope) === scopeKey)
      ? dataset : undefined;
  };
  return {
    load(query: PerformanceQuery, dimension: PerformanceGroupBy, now: number, scopeKey?: string): Promise<ApiResult<PerformanceDataset>> {
      const request = buildPerformanceQuery(query, dimension, now);
      const previous = cachedFor(dimension, scopeKey);
      const key = JSON.stringify([queryKey(request), request.start, request.end, scopeKey]);
      const flight = pending.get(dimension);
      if (flight?.key === key) return flight.promise;
      if (previous !== undefined && previous.loadedAt >= now && JSON.stringify(previous.request) === JSON.stringify(request)) {
        pending.delete(dimension);
        return Promise.resolve({ data: previous });
      }
      const promise = fetchDataset(request, now, reusable(previous, request) ? previous : undefined)
        .then(result => {
          if (result.data !== undefined && pending.get(dimension)?.promise === promise) cached.set(dimension, result.data);
          return result;
        })
        .finally(() => {
          if (pending.get(dimension)?.promise === promise) pending.delete(dimension);
        });
      pending.set(dimension, { key, promise });
      return promise;
    },
    get(query: PerformanceQuery, dimension: PerformanceGroupBy, now: number, scopeKey?: string): PerformanceDataset | undefined {
      const previous = cachedFor(dimension, scopeKey);
      const request = buildPerformanceQuery(query, dimension, now);
      return reusable(previous, request) ? previous : undefined;
    },
  };
};

const addCount = (previous: number, delta: number): number => {
  const count = previous + delta;
  if (!Number.isSafeInteger(count)) throw new RangeError('Performance count exceeds the safe integer range');
  return count;
};

const addHistogram = (accumulator: Map<number, HistogramBucket>, delta: readonly HistogramBucket[]): void => {
  for (const bucket of delta) {
    const existing = accumulator.get(bucket.lower);
    if (existing === undefined) accumulator.set(bucket.lower, { ...bucket });
    else {
      if (existing.upper !== bucket.upper) throw new Error('Performance slices disagree on histogram bounds');
      existing.count = addCount(existing.count, bucket.count);
    }
  }
};

const compareKeyGroup = (left: string, right: string, keyNames: ReadonlyMap<string, string>): number => {
  if (left === right) return 0;
  if (left === OTHER_SERIES_ID) return 1;
  if (right === OTHER_SERIES_ID) return -1;
  return compareApiKeysByName(
    { id: left, name: keyNames.get(left) ?? left },
    { id: right, name: keyNames.get(right) ?? right },
  );
};

type AccumulatedRow = Counters & {
  bucket: string;
  ttft: Map<number, HistogramBucket>;
  tpot: Map<number, HistogramBucket>;
};

const sumDecodedRows = (
  items: Iterable<{ bucket: string; row: DecodedRow }>,
  keyNames?: ReadonlyMap<string, string>,
): PerformanceDisplayRecord[] => {
  const sums = new Map<string, AccumulatedRow>();
  for (const { bucket, row } of items) {
    const key = `${bucket}\0${row.group}`;
    let target = sums.get(key);
    if (target === undefined) {
      target = { bucket, group: row.group, requests: 0, errors: 0, ttftSamples: 0, tpotSamples: 0, neutral: 0, ttft: new Map(), tpot: new Map() };
      sums.set(key, target);
    }
    target.requests = addCount(target.requests, row.requests);
    target.errors = addCount(target.errors, row.errors);
    target.ttftSamples = addCount(target.ttftSamples, row.ttftSamples);
    target.tpotSamples = addCount(target.tpotSamples, row.tpotSamples);
    target.neutral = addCount(target.neutral, row.neutral);
    addHistogram(target.ttft, row.ttft);
    addHistogram(target.tpot, row.tpot);
  }
  return [...sums.values()].map(({ ttft, tpot, ...counters }) => {
    const ttftBuckets = [...ttft.values()];
    const tpotBuckets = [...tpot.values()];
    return {
      ...counters,
      ttftMsP50: percentileFromBuckets(ttftBuckets, 0.5),
      ttftMsP95: percentileFromBuckets(ttftBuckets, 0.95),
      ttftMsP99: percentileFromBuckets(ttftBuckets, 0.99),
      tpotUsP50: percentileFromBuckets(tpotBuckets, 0.5),
      tpotUsP95: percentileFromBuckets(tpotBuckets, 0.95),
      tpotUsP99: percentileFromBuckets(tpotBuckets, 0.99),
    };
  }).sort((a, b) => a.bucket.localeCompare(b.bucket) || (
    keyNames !== undefined ? compareKeyGroup(a.group, b.group, keyNames) : a.group.localeCompare(b.group)
  ));
};

const sum = (
  buckets: readonly DecodedSlice[],
  mode: 'series' | 'rows' | 'total',
  keyNames?: ReadonlyMap<string, string>,
): PerformanceDisplayRecord[] => {
  const items: Array<{ bucket: string; row: DecodedRow }> = [];
  for (const slice of buckets) {
    const bucket = mode === 'series' ? slice.bucket : 'all';
    const rows = mode === 'total' ? (slice.total === undefined ? [] : [slice.total]) : slice.rows;
    for (const row of rows) items.push({ bucket, row });
  }
  return sumDecodedRows(items, mode === 'total' ? undefined : keyNames);
};

export const performanceRanking = ({ request, snapshot }: PerformanceDataset): PerformanceDisplayRecord[] => sum(
  snapshot.buckets,
  'rows',
  request.dimension === 'keyId' ? new Map(snapshot.keys.map(key => [key.id, key.name])) : undefined,
);

export interface PerformanceRankingView {
  rows: PerformanceDisplayRecord[];
  labelByGroup?: Map<string, string> | undefined;
  membersByGroup?: Map<string, readonly string[]> | undefined;
}

const groupSliceModels = (slices: readonly DecodedSlice[]) => {
  const rawRequests = new Map<string, number>();
  for (const slice of slices) {
    for (const row of slice.rows) {
      rawRequests.set(row.group, addCount(rawRequests.get(row.group) ?? 0, row.requests));
    }
  }
  return groupModelNames([...rawRequests.keys()], rawRequests);
};

// Merges model variants by raw histogram counts before percentile evaluation so
// P50/P95/P99 for a grouped model match an exact union over its requests.
export const performanceRankingForDisplay = ({
  dataset,
  breakdown,
  mergeModelVariants,
}: {
  dataset: PerformanceDataset;
  breakdown: PerformanceGroupBy;
  mergeModelVariants: boolean;
}): PerformanceRankingView => {
  if (breakdown !== 'model' || !mergeModelVariants) {
    return { rows: performanceRanking(dataset) };
  }
  const grouped = groupSliceModels(dataset.snapshot.buckets);
  const items: Array<{ bucket: string; row: DecodedRow }> = [];
  for (const slice of dataset.snapshot.buckets) {
    for (const row of slice.rows) {
      const key = grouped.keyOf.get(row.group)!;
      items.push({ bucket: 'all', row: key === row.group ? row : { ...row, group: key } });
    }
  }
  return {
    rows: sumDecodedRows(items),
    labelByGroup: new Map(grouped.groups.map(entry => [entry.id, entry.label])),
    membersByGroup: new Map(grouped.groups.flatMap(entry => entry.members === undefined ? [] : [[entry.id, entry.members] as const])),
  };
};

export interface PerformanceChartData {
  series: PerformanceDisplayRecord[];
  seriesByGroup: Map<string, SeriesLegendEntry>;
  other: ChartSectionOther | undefined;
}

export const buildPerformanceChartData = ({
  dataset,
  buckets,
  groupBy,
  metric,
  mergeModelVariants,
  foldSmallSeries,
  hidden,
  labels,
  otherLabel,
}: {
  dataset: PerformanceDataset;
  buckets: readonly ChartBucket[];
  groupBy: PerformanceGroupBy;
  metric: PerformanceMetric;
  mergeModelVariants: boolean;
  foldSmallSeries: boolean;
  hidden: ReadonlySet<string>;
  labels: PerformanceLabels;
  otherLabel: string;
}): PerformanceChartData => {
  const bucketKeys = new Set(buckets.map(bucket => bucket.key));
  const windowSlices = dataset.snapshot.buckets.filter(slice => bucketKeys.has(slice.bucket));
  const groupedModels = groupBy === 'model' && mergeModelVariants ? groupSliceModels(windowSlices) : null;

  const groupedSlices: Array<{ bucket: string; row: DecodedRow }> = [];
  const baselineRequests = new Map<string, number>();
  const activeSamples = new Map<string, number>();
  for (const slice of windowSlices) {
    for (const row of slice.rows) {
      const id = groupedModels === null ? row.group : groupedModels.keyOf.get(row.group)!;
      const mappedRow = id === row.group ? row : { ...row, group: id };
      groupedSlices.push({ bucket: slice.bucket, row: mappedRow });
      baselineRequests.set(id, addCount(baselineRequests.get(id) ?? 0, row.requests));
      const samples = metric === 'ttft' ? row.ttftSamples : row.tpotSamples;
      activeSamples.set(id, addCount(activeSamples.get(id) ?? 0, samples));
    }
  }

  const orderedIds = groupBy === 'keyId'
    ? sortApiKeyIdsByName([...baselineRequests.keys()], labels.keys)
    : [...baselineRequests.keys()].sort();
  const presentItems: Array<{ id: string; label: string; members?: readonly string[] | undefined }> = groupedModels !== null
    ? groupedModels.groups.map(entry => ({ id: entry.id, label: entry.label, members: entry.members }))
    : orderedIds.map(id => ({
        id,
        label: resolvePerformanceGroup(id, groupBy, labels),
      }));

  const explicitHues = groupBy === 'upstream' ? labels.upstreamHues : undefined;
  const hueByGroup = stableSeriesHues(presentItems.map(item => item.id), baselineRequests, explicitHues);
  const { top, other: otherItems } = partitionSeriesForOther(presentItems, activeSamples, foldSmallSeries);
  const otherIdSet = new Set(otherItems.map(item => item.id));

  const plotItems: Array<{ bucket: string; row: DecodedRow }> = [];
  for (const entry of groupedSlices) {
    if (otherIdSet.has(entry.row.group)) {
      if (!hidden.has(entry.row.group)) {
        plotItems.push({ bucket: entry.bucket, row: { ...entry.row, group: OTHER_SERIES_ID } });
      }
    } else {
      plotItems.push(entry);
    }
  }

  const series = sumDecodedRows(plotItems, groupBy === 'keyId' ? labels.keys : undefined);
  const seriesByGroup = new Map<string, SeriesLegendEntry>(top.map(item => [item.id, {
    id: item.id,
    label: item.label,
    hue: hueByGroup.get(item.id)!,
    members: item.members,
  }]));
  if (otherItems.length > 0) {
    seriesByGroup.set(OTHER_SERIES_ID, {
      id: OTHER_SERIES_ID,
      label: otherLabel,
      hue: 0,
      color: OTHER_SERIES_COLOR,
    });
  }

  return { series, seriesByGroup, other: otherSeriesGroup(otherItems) };
};

export const performanceOverviewForDisplay = ({ request, snapshot }: PerformanceDataset): PerformanceOverviewView => {
  const { buckets, globalSummary } = snapshot;
  const keys = sortApiKeysByName(snapshot.keys);
  const keyNames = new Map(keys.map(key => [key.id, key.name]));
  const collect = <T>(values: (facets: PerformanceSlice['dimensionValues']) => T[], compare?: (a: T, b: T) => number) =>
    [...new Set(buckets.flatMap(bucket => values(bucket.dimensionValues)))].sort(compare);
  const dimensionValues = {
    models: collect(values => values.models), upstreams: collect(values => values.upstreams),
    operations: collect(values => values.operations), runtimeLocations: collect(values => values.runtimeLocations),
    keyIds: sortApiKeyIdsByName([...new Set(buckets.flatMap(bucket => bucket.dimensionValues.keyIds))], keyNames),
    userIds: collect(values => values.userIds, (a, b) => a - b),
  };
  const userIds = new Set([...snapshot.metadataVisibility.userIds, ...dimensionValues.userIds]);
  const upstreamIds = new Set([...snapshot.metadataVisibility.upstreamIds, ...dimensionValues.upstreams]);
  const rowKeyNames = request.dimension === 'keyId' ? keyNames : undefined;
  return {
    series: sum(buckets, 'series', rowKeyNames),
    rows: sum(buckets, 'rows', rowKeyNames),
    summary: globalSummary === undefined ? sum(buckets, 'total')[0] ?? null : globalSummary,
    dimensionValues,
    users: snapshot.users.filter(row => userIds.has(row.id)),
    upstreams: snapshot.upstreams.filter(row => upstreamIds.has(row.id)),
    keys,
  };
};
