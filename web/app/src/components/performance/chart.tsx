import { LineChart, type CustomizedCalloutData } from '@fluentui/react-charts';
import { useMemo, type ReactNode } from 'react';

import { useTranslation } from '../../i18n/translation';
import type { PerformancePlot, PerformanceChartPointDetails } from './plot';
import { ChartSection, type ChartSectionOther, type ChartSeries, ChartCalloutTable, chartTickCount, chartTickValues, formatAxisDate, formatCalloutTitle, useChartFrame, ChartHost, FluentChartPlot, visibleSeriesData } from '@floway-dev/web-charts';
import { useLocale } from '@floway-dev/web-i18n';
import { formatDuration, formatTokenRate } from '@floway-dev/web-lib';
import { makeStyles } from '@floway-dev/web-winui';

const chartMargins = { top: 16, right: 20, bottom: 42, left: 64 } as const;
// `yAxisTickCount` is ignored on a log scale, so labels thin out instead of
// ticks: every significant digit stays a gridline, only 1/2/5 gets a label.
const LABELLED_LOG_MANTISSAS = [1, 2, 5];
const labelledOnLogAxis = (value: number): boolean => {
  if (!(value > 0)) return false;
  const mantissa = value / 10 ** Math.floor(Math.log10(value));
  return LABELLED_LOG_MANTISSAS.some(candidate => Math.abs(mantissa - candidate) < 0.01);
};
// The per-series highlight circle would contradict the callout table, so it
// loses its paint rather than its box: Fluent anchors the callout of a focused
// point to that circle's bounding rect, which `display` would collapse onto the
// origin.
const usePerformanceChartStyles = makeStyles({
  root: {
    '& circle[id*="staticHighlightCircle"]': { visibility: 'hidden' },
  },
});
export function PerformanceChartSection({
  actions,
  chart,
  hidden,
  onHiddenChange,
  other,
  title,
}: {
  actions?: ReactNode;
  chart: PerformancePlot;
  hidden: Set<string>;
  onHiddenChange: (next: Set<string>) => void;
  other?: ChartSectionOther | undefined;
  title: string;
}) {
  const { t } = useTranslation();
  return <ChartSection
    actions={actions}
    controlsLabel={t('monitoring.performance.series.label')}
    entries={chart.entries}
    hidden={hidden}
    onHiddenChange={onHiddenChange}
    other={other}
    title={title}
    weights={chart.weights}
  >
    <PerformanceChart chart={chart} hidden={hidden} />
  </ChartSection>;
}

function PerformanceChart({ chart, hidden }: { chart: PerformancePlot; hidden: Set<string> }) {
  const { t } = useTranslation();
  const chartStyles = usePerformanceChartStyles();
  const chartRootStyles = useChartFrame();
  const locale = useLocale();
  const formatter = chart.metric === 'ttft'
    ? (value: number) => formatDuration(value, locale)
    : formatTokenRate;
  const entryByLegend = useMemo(() => new Map(chart.entries.map(entry => [entry.legend, entry])), [chart.entries]);
  const visibleData = useMemo(() => visibleSeriesData(chart.entries, chart.data, hidden), [chart.data, chart.entries, hidden]);
  const values = visibleData.lineChartData?.flatMap(series => series.data.map(point => point.y).filter((value): value is number => typeof value === 'number' && value > 0)) ?? [];
  const yRange = values.length ? { yMaxValue: Math.max(...values), yMinValue: Math.min(...values) } : {};
  const labelByTime = useMemo(() => new Map(chart.buckets.map(bucket => [bucket.date.getTime(), bucket.label])), [chart.buckets]);
  // The chart keeps its focus state across a range or metric switch and can ask
  // for a callout carrying legends from the replaced dataset; such a row is
  // dropped rather than substituted.
  const callout = (time: number, values: ReadonlyArray<{ legend: string; y: number; color: string }>) => {
    const rows = values
      .filter(item => item.y > 0)
      .toSorted((left, right) => right.y - left.y)
      .flatMap(item => {
        const entry = entryByLegend.get(item.legend);
        return entry ? [{ color: item.color, entry }] : [];
      });
    return rows.length === 0 ? null : <PerformanceChartCallout details={chart.details.get(time)} rows={rows} title={formatCalloutTitle(new Date(time), labelByTime, locale)} />;
  };
  const focusCallout = (data?: CustomizedCalloutData) => data
    ? callout(data.x instanceof Date ? data.x.getTime() : Number(data.x), data.values)
    : null;
  const pointerCallout = (time: number) => callout(time, visibleData.lineChartData?.flatMap(series => {
    const point = series.data.find(candidate => candidate.x instanceof Date && candidate.x.getTime() === time);
    return point ? [{ legend: series.legend, y: Number(point.y), color: series.color! }] : [];
  }) ?? []);

  return <ChartHost className={chartStyles.root} emptyText={t('monitoring.performance.empty')} hasData={Boolean(visibleData.lineChartData?.length)}>
    {({ element, size }) => <FluentChartPlot data={visibleData} element={element} end={chart.buckets.at(-1)!.date.getTime()} form="line" margins={chartMargins} renderCallout={pointerCallout} size={size} start={chart.buckets[0]!.date.getTime()}>
      <LineChart
        styles={chartRootStyles}
        customDateTimeFormatter={formatAxisDate}
        data={visibleData}
        enablePerfOptimization
        height={size.height}
        hideLegend
        margins={chartMargins}
        onRenderCalloutPerStack={focusCallout}
        tickValues={chartTickValues(chart.buckets, chartTickCount(size.width - chartMargins.left - chartMargins.right)).map(bucket => bucket.date)}
        width={size.width}
        xAxistickSize={-Math.max(0, size.height - chartMargins.top - chartMargins.bottom)}
        yAxisTickFormat={(value: number) => labelledOnLogAxis(value) ? formatter(value) : ''}
        {...yRange}
        yScaleType="log"
      />
    </FluentChartPlot>}
  </ChartHost>;
}

function PerformanceChartCallout({ details, rows, title }: {
  details: ReadonlyMap<string, PerformanceChartPointDetails> | undefined;
  rows: ReadonlyArray<{ color: string; entry: ChartSeries }>;
  title: string;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  return (
    <div className="grid max-w-[min(420px,calc(100vw-48px))] min-w-[300px] gap-1 overflow-hidden">
      <ChartCalloutTable
        columns={[
          { key: 'ttft', label: t('monitoring.performance.metric.ttft') },
          { key: 'outputSpeed', label: t('monitoring.performance.metric.outputSpeed') },
        ]}
        rows={rows.map(({ color, entry }) => {
          const point = details?.get(entry.id);
          return { color, key: entry.id, label: entry.label, values: [formatDuration(point?.ttft ?? null, locale), formatTokenRate(point?.outputSpeed ?? null)] };
        })}
        title={title}
      />
    </div>
  );
}
