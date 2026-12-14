import { useMemo } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  performancePercentileTailOf,
  performanceSortDirectionForKey,
  performanceValue,
  resolvePerformanceGroup,
  type PerformanceDisplayRecord,
  type PerformanceGroupBy,
  type PerformanceLabels,
  type PerformancePercentile,
  type PerformanceTableSort,
  type PerformanceTableSortKey,
} from './overview';
import { compareApiKeysByName } from '@floway-dev/gateway-contracts';
import { SeriesIncludesText } from '@floway-dev/web-charts';
import { useLocale } from '@floway-dev/web-i18n';
import { formatDuration, formatCount, formatTokenRate } from '@floway-dev/web-lib';
import {
  EmptyStateLine,
  sortDirectionProps,
  TableTrailingCell,
  TableTrailingHeader,
  TableColumns,
  TruncationTooltip,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { fluentComponents } from '@floway-dev/web-winui';

const {
  Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Tooltip,
} = fluentComponents;

export function PerformanceTable({
  groupBy,
  labelByGroup,
  labels,
  membersByGroup,
  onSortChange,
  percentile,
  rows,
  sort,
}: {
  groupBy: PerformanceGroupBy;
  labelByGroup?: ReadonlyMap<string, string> | undefined;
  labels: PerformanceLabels;
  membersByGroup?: ReadonlyMap<string, readonly string[]> | undefined;
  onSortChange: (sort: PerformanceTableSort) => void;
  percentile: PerformancePercentile;
  rows: PerformanceDisplayRecord[];
  sort: PerformanceTableSort;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const sortBy = (key: PerformanceTableSortKey) => onSortChange(sort.key === key
    ? { key, direction: sort.direction === 'ascending' ? 'descending' : 'ascending' }
    : { key, direction: performanceSortDirectionForKey(key) });
  const sortedRows = useMemo(() => rows.toSorted((left, right) => {
    const leftValue = performanceTableSortValue(left, sort.key, groupBy, labels, labelByGroup, percentile);
    const rightValue = performanceTableSortValue(right, sort.key, groupBy, labels, labelByGroup, percentile);
    const order = groupBy === 'keyId' && sort.key === 'group'
      ? compareApiKeysByName(
          { id: left.group, name: String(leftValue) },
          { id: right.group, name: String(rightValue) },
        )
      : typeof leftValue === 'string' && typeof rightValue === 'string'
        ? leftValue.localeCompare(rightValue)
        : Number(leftValue) - Number(rightValue);
    if (order !== 0) return sort.direction === 'ascending' ? order : -order;
    if (groupBy === 'keyId') {
      return compareApiKeysByName(
        { id: left.group, name: resolvePerformanceGroup(left.group, 'keyId', labels) },
        { id: right.group, name: resolvePerformanceGroup(right.group, 'keyId', labels) },
      );
    }
    return 0;
  }), [groupBy, labelByGroup, labels, percentile, rows, sort]);
  const sortDirection = (key: PerformanceTableSortKey) => sort.key === key ? sort.direction : undefined;

  return <section className="grid gap-2.5 min-w-0">
    <ScrollArea axes="horizontal" className="rounded-[var(--winui-overlay-corner-radius,8px)] min-w-0"><Table aria-label={t(`monitoring.performance.groupBy.${groupBy}`)} size="small" className="min-w-[570px]">
      {/* Sizing the four measure columns to their widest label leaves the rest
          to the name, the only column whose content has no bound. */}
      <TableColumns widths={[null, '112px', '88px', '112px', '160px']} />
      <TableHeader><TableRow><TableHeaderCell sortable {...sortDirectionProps(sortDirection('group'))} onClick={() => sortBy('group')}>{t(`monitoring.performance.filters.${groupBy}`)}</TableHeaderCell><TableTrailingHeader sortable {...sortDirectionProps(sortDirection('requests'))} onClick={() => sortBy('requests')} className="whitespace-nowrap">{t('monitoring.performance.tables.requests')}</TableTrailingHeader><TableTrailingHeader sortable {...sortDirectionProps(sortDirection('errors'))} onClick={() => sortBy('errors')} className="whitespace-nowrap">{t('monitoring.performance.tables.errors')}</TableTrailingHeader><TableTrailingHeader sortable {...sortDirectionProps(sortDirection('ttft'))} onClick={() => sortBy('ttft')} className="whitespace-nowrap">{t('monitoring.performance.tables.ttft', { percentile })}</TableTrailingHeader><TableTrailingHeader sortable {...sortDirectionProps(sortDirection('speed'))} onClick={() => sortBy('speed')} className="whitespace-nowrap">{t('monitoring.performance.tables.speed', { tail: performancePercentileTailOf(percentile) })}</TableTrailingHeader></TableRow></TableHeader>
      <TableBody>{sortedRows.length ? sortedRows.map(row => {
        const displayName = labelByGroup?.get(row.group) ?? resolvePerformanceGroup(row.group, groupBy, labels);
        const members = membersByGroup?.get(row.group);
        return <TableRow key={row.group}><TableCell>{members !== undefined
          ? <Tooltip content={<SeriesIncludesText names={members} />} relationship="description">
              <span className="winui-focus-rect block overflow-hidden text-ellipsis whitespace-nowrap" tabIndex={0}>{displayName}</span>
            </Tooltip>
          : <TruncationTooltip content={row.group} relationship="description">{measureRef => <span className="winui-focus-rect block overflow-hidden text-ellipsis whitespace-nowrap" ref={measureRef} tabIndex={0}>{displayName}</span>}</TruncationTooltip>
        }</TableCell><TableTrailingCell>{formatCount(row.requests, locale)}</TableTrailingCell><TableTrailingCell>{formatCount(row.errors, locale)}</TableTrailingCell><TableTrailingCell>{formatPerformanceLatency(row, percentile, locale)}</TableTrailingCell><TableTrailingCell>{formatPerformanceSpeed(row, percentile)}</TableTrailingCell></TableRow>;
      }) : <TableRow><TableCell colSpan={5}><EmptyStateLine>{t('monitoring.performance.empty')}</EmptyStateLine></TableCell></TableRow>}</TableBody>
    </Table></ScrollArea>
  </section>;
}

const formatPerformanceLatency = (row: PerformanceDisplayRecord, percentile: PerformancePercentile, locale: string): string =>
  formatDuration(performanceValue(row, 'ttft', percentile), locale);

const formatPerformanceSpeed = (row: PerformanceDisplayRecord, percentile: PerformancePercentile): string =>
  formatTokenRate(performanceValue(row, 'tokPerSec', percentile));

const performanceTableSortValue = (
  row: PerformanceDisplayRecord,
  key: PerformanceTableSortKey,
  groupBy: PerformanceGroupBy,
  labels: PerformanceLabels,
  labelByGroup: ReadonlyMap<string, string> | undefined,
  percentile: PerformancePercentile,
): string | number => {
  if (key === 'group') return labelByGroup?.get(row.group) ?? resolvePerformanceGroup(row.group, groupBy, labels);
  if (key === 'requests' || key === 'errors') return row[key];
  return performanceValue(row, key === 'ttft' ? 'ttft' : 'tokPerSec', percentile) ?? Number.NEGATIVE_INFINITY;
};
