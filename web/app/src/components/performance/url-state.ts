import { parseDashboardRange, serializeDashboardRange } from '../monitoring/dashboard-time';
import { clearGroupedMonitoringFilters } from '../monitoring/filter-state';
import { parseHiddenSeries, serializeHiddenSeries } from '../monitoring/hidden-series-url';
import {
  defaultPerformanceTableSort,
  performanceGroupByValues,
  performancePercentiles,
  performanceSortDirectionForKey,
  performanceTableSortKeys,
  type PerformanceUrlState,
} from './overview';
import { oneOf, repeatedValues } from '@floway-dev/web-lib';

export const parsePerformanceUrlState = (search: URLSearchParams): PerformanceUrlState => {
  const metric = oneOf(search.get('m'), ['ttft', 'tokPerSec'], 'ttft');
  const groupBy = oneOf(search.get('g'), performanceGroupByValues, 'model');
  const filters = clearGroupedMonitoringFilters({
    model: repeatedValues(search, 'fm'),
    upstream: repeatedValues(search, 'fu'),
    operation: repeatedValues(search, 'fo'),
    runtimeLocation: repeatedValues(search, 'fr'),
    userId: repeatedValues(search, 'fusr'),
    keyId: repeatedValues(search, 'fk'),
  }, groupBy);
  const sortKey = oneOf(search.get('sort'), performanceTableSortKeys, defaultPerformanceTableSort.key);
  return {
    metric,
    // Older links keep the active chart's reading when adopting a shared percentile.
    percentile: oneOf(search.get('p') ?? search.get(metric === 'ttft' ? 'ttft_p' : 'speed_p'), performancePercentiles, 'p95'),
    breakdown: oneOf(search.get('tab'), performanceGroupByValues, 'model'),
    sort: {
      key: sortKey,
      direction: oneOf(search.get('dir'), ['ascending', 'descending'], performanceSortDirectionForKey(sortKey)),
    },
    groupBy,
    range: parseDashboardRange(search),
    filters,
    hidden: parseHiddenSeries(search, 'hide'),
  };
};

export const serializePerformanceUrlState = (state: PerformanceUrlState): URLSearchParams => {
  const search = new URLSearchParams();
  if (state.metric !== 'ttft') search.set('m', state.metric);
  if (state.percentile !== 'p95') search.set('p', state.percentile);
  if (state.breakdown !== 'model') search.set('tab', state.breakdown);
  if (state.sort.key !== defaultPerformanceTableSort.key) search.set('sort', state.sort.key);
  if (state.sort.direction !== performanceSortDirectionForKey(state.sort.key)) search.set('dir', state.sort.direction);
  if (state.groupBy !== 'model') search.set('g', state.groupBy);
  serializeDashboardRange(search, state.range);
  const filters = [
    ['fm', state.filters.model],
    ['fu', state.filters.upstream],
    ['fo', state.filters.operation],
    ['fr', state.filters.runtimeLocation],
    ['fusr', state.filters.userId],
    ['fk', state.filters.keyId],
  ] as const;
  for (const [key, values] of filters) {
    for (const value of values) search.append(key, value);
  }
  serializeHiddenSeries(search, 'hide', state.hidden);
  return search;
};
