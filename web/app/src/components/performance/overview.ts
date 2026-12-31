import type { DashboardRange } from '../monitoring/dashboard-time';
import { clearGroupedMonitoringFilters } from '../monitoring/filter-state';
import { compareApiKeysByName } from '@floway-dev/gateway-contracts';
import { OTHER_SERIES_ID } from '@floway-dev/web-charts';

export type PerformanceRange = DashboardRange;
export type PerformanceGroupBy = 'keyId' | 'userId' | 'model' | 'upstream' | 'operation' | 'runtimeLocation';
export type PerformanceMetric = 'ttft' | 'tokPerSec';
export type PerformancePercentile = 'p50' | 'p95' | 'p99';
export type PerformanceTableSortKey = 'group' | 'requests' | 'errors' | 'ttft' | 'speed';
export type PerformanceTableSortDirection = 'ascending' | 'descending';

export interface PerformanceTableSort {
  direction: PerformanceTableSortDirection;
  key: PerformanceTableSortKey;
}

export const performancePercentiles: readonly PerformancePercentile[] = ['p50', 'p95', 'p99'];
export const performanceGroupByValues: readonly PerformanceGroupBy[] = ['model', 'upstream', 'operation', 'runtimeLocation', 'userId', 'keyId'];
export const performanceTableSortKeys: readonly PerformanceTableSortKey[] = ['group', 'requests', 'errors', 'ttft', 'speed'];
export const defaultPerformanceTableSort: PerformanceTableSort = { direction: 'descending', key: 'requests' };

// A name column reads best A to Z, every measure best from its largest value
// down; a new column opens in the direction its content is usually read in.
export const performanceSortDirectionForKey = (key: PerformanceTableSortKey): PerformanceTableSortDirection =>
  key === 'group' ? 'ascending' : 'descending';

export interface PerformanceDisplayRecord {
  bucket: string;
  group: string;
  requests: number;
  errors: number;
  ttftSamples: number;
  tpotSamples: number;
  neutral: number;
  ttftMsP50: number | null;
  ttftMsP95: number | null;
  ttftMsP99: number | null;
  tpotUsP50: number | null;
  tpotUsP95: number | null;
  tpotUsP99: number | null;
}

export interface PerformanceFilters {
  model: string[];
  upstream: string[];
  operation: string[];
  runtimeLocation: string[];
  userId: string[];
  keyId: string[];
}

export interface PerformanceUrlState {
  metric: PerformanceMetric;
  percentile: PerformancePercentile;
  breakdown: PerformanceGroupBy;
  sort: PerformanceTableSort;
  groupBy: PerformanceGroupBy;
  range: PerformanceRange;
  filters: PerformanceFilters;
  hidden: string[];
}

export interface PerformanceOverviewView {
  summary: PerformanceDisplayRecord | null;
  dimensionValues: {
    models: string[];
    upstreams: string[];
    operations: string[];
    runtimeLocations: string[];
    keyIds: string[];
    userIds: number[];
  };
  users: Array<{ id: number; username: string }>;
  upstreams: Array<{ id: string; name: string; hue: number }>;
  keys: Array<{ id: string; name: string; createdAt: string }>;
}

export const performanceValue = (
  record: PerformanceDisplayRecord,
  metric: PerformanceMetric,
  percentile: PerformancePercentile,
): number | null => {
  const ttft = percentile === 'p50' ? record.ttftMsP50 : percentile === 'p95' ? record.ttftMsP95 : record.ttftMsP99;
  if (metric === 'ttft') return ttft;
  const us = percentile === 'p50' ? record.tpotUsP50 : percentile === 'p95' ? record.tpotUsP95 : record.tpotUsP99;
  return us === null || us <= 0 ? null : 1_000_000 / us;
};

// p95 leaves five percent of readings below it, which is the share the speed
// column calls the worst.
const performancePercentileTail: Record<PerformancePercentile, number> = { p50: 50, p95: 5, p99: 1 };

export const performancePercentileTailOf = (percentile: PerformancePercentile): number => performancePercentileTail[percentile];

// Indexed rather than scanned per call: a group is resolved to a name once per
// chart series, once per table row and twice per sort comparison.
export interface PerformanceLabels {
  upstreams: ReadonlyMap<string, string>;
  upstreamHues: ReadonlyMap<string, number>;
  users: ReadonlyMap<string, string>;
  keys: ReadonlyMap<string, string>;
}

export const performanceLabels = (
  overview: Pick<PerformanceOverviewView, 'users' | 'keys'>,
  upstreams: readonly { id: string; name: string; hue: number }[],
): PerformanceLabels => ({
  upstreams: new Map(upstreams.map(upstream => [upstream.id, upstream.name])),
  upstreamHues: new Map(upstreams.map(upstream => [upstream.id, upstream.hue])),
  users: new Map(overview.users.map(user => [String(user.id), user.username])),
  keys: new Map(overview.keys.map(key => [key.id, key.name])),
});

export const resolvePerformanceGroup = (
  group: string,
  groupBy: PerformanceGroupBy,
  labels: PerformanceLabels,
): string => {
  if (groupBy === 'upstream') return labels.upstreams.get(group) ?? group;
  if (groupBy === 'userId') return labels.users.get(group) ?? `user ${group}`;
  if (groupBy === 'keyId') return labels.keys.get(group) ?? group;
  return group;
};

export const comparePerformanceKeyGroup = (left: string, right: string, keyNames: ReadonlyMap<string, string>): number => {
  if (left === right) return 0;
  if (left === OTHER_SERIES_ID) return 1;
  if (right === OTHER_SERIES_ID) return -1;
  return compareApiKeysByName(
    { id: left, name: keyNames.get(left) ?? left },
    { id: right, name: keyNames.get(right) ?? right },
  );
};

export { parsePerformanceUrlState, serializePerformanceUrlState } from './url-state';

type PerformanceDimensionState = Pick<PerformanceUrlState, 'groupBy' | 'filters' | 'hidden'>;
type NormalizedPerformanceDimensions<State extends PerformanceDimensionState> = {
  changed: boolean;
  state: Omit<State, keyof PerformanceDimensionState> & PerformanceDimensionState;
};

export const normalizePerformanceDimensionsForRuntime = <State extends PerformanceDimensionState>(
  state: State,
  cloudflare: boolean,
): NormalizedPerformanceDimensions<State> => {
  if (cloudflare || (state.groupBy !== 'runtimeLocation' && state.filters.runtimeLocation.length === 0)) {
    return { changed: false, state };
  }
  const groupedByRegion = state.groupBy === 'runtimeLocation';
  const groupBy = groupedByRegion ? 'model' : state.groupBy;
  const filtersWithoutRegion = { ...state.filters, runtimeLocation: [] };
  return {
    changed: true,
    state: {
      ...state,
      groupBy,
      filters: groupedByRegion ? clearGroupedMonitoringFilters(filtersWithoutRegion, groupBy) : filtersWithoutRegion,
      hidden: groupedByRegion ? [] : state.hidden,
    },
  };
};

export const normalizePerformanceBreakdownForRuntime = (
  breakdown: PerformanceGroupBy,
  cloudflare: boolean,
): PerformanceGroupBy => !cloudflare && breakdown === 'runtimeLocation' ? 'model' : breakdown;
