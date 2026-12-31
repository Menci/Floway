import { AreaChart, LineChart } from '@fluentui/react-charts';
import { useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react';

import { useTranslation } from '../../i18n/translation';
import { formatCompactDecimalCount, formatRatePercent } from './metrics';
import { summarizeCounters } from './plot';
import type { UsageChartModel } from './types';
import {
  ChartCalloutTable,
  ChartHost,
  ChartSection,
  chartMargins,
  chartPlotWidth,
  chartTickCount,
  chartTickValues,
  FluentChartPlot,
  formatAxisDate,
  formatCalloutTitle,
  useChartFrame,
  useFluentSeriesPlot,
  type ChartSectionOther,
  type FluentChartCalloutRow,
} from '@floway-dev/web-charts';
import { useLocale } from '@floway-dev/web-i18n';
import { formatCount, formatUsd } from '@floway-dev/web-lib';
import { makeStyles } from '@floway-dev/web-winui';

// Distinct hues are how a multi-series plot is read, so the series paint is
// deliberately left in the UA's `forced-color-adjust: preserve-parent-color`
// for `svg`; only Fluent's axis text and gridlines opt back in.
// https://drafts.csswg.org/css-color-adjust-1/#forced-color-adjust-prop
const useAreaBoundaryStyles = makeStyles({
  root: {
    // Fluent fades a stacked area's own boundary to 0.3 at rest and restores it
    // only while the callout is open, redrawing every outline in the plot on
    // hover; the boundary separates one band from the next, so hold it at full
    // strength in every state.
    '& path[id*="-line-"]': { opacity: '1', strokeWidth: '2px' },
    // At Fluent's 0.7 two adjacent palette hues meet as near-solid blocks and
    // the boundary between them stops reading; 0.42 keeps each band a tint of
    // the surface it sits on, in either scheme.
    '& path[id*="-graph-"]': { fillOpacity: '0.42' },
  },
});

const TOKEN_CALLOUT_COLUMNS = ['requests', 'cost', 'total', 'cached', 'cachedRate', 'prefill', 'output'] as const;

// A pointer callout cannot be scrolled. Wrap the row label above the
// measurements and share column tracks so values stay aligned with headers.
const useCalloutStyles = makeStyles({
  tokens: {
    '@media (max-width: 560px)': {
      '& table': {
        display: 'grid',
        gridTemplateColumns: `repeat(${TOKEN_CALLOUT_COLUMNS.length}, auto)`,
        columnGap: '4px',
        width: 'calc(100vw - 48px)',
        whiteSpace: 'normal',
      },
      '& :is(thead, tbody, tr)': { display: 'grid', gridColumn: '1 / -1', gridTemplateColumns: 'subgrid' },
      '& :is(th, td)': { paddingInline: 0, minWidth: 0 },
      '& :is(th, td):first-child': { gridColumn: '1 / -1', maxWidth: 'none', paddingBottom: 0 },
      '& tbody tr + tr': { marginTop: '4px' },
      '& :is(th, td) span': { overflowWrap: 'anywhere' },
    },
  },
});

export function UsageChartSection({
  actions,
  chart,
  detailsLabel,
  hidden,
  onHiddenChange,
  other,
  title,
  valueFormatter,
}: {
  actions?: ReactNode;
  chart: UsageChartModel;
  detailsLabel: string;
  hidden: Set<string>;
  onHiddenChange: (next: Set<string>) => void;
  other?: ChartSectionOther | undefined;
  title: string;
  valueFormatter: (value: number) => string;
}) {
  return (
    <ChartSection
      actions={actions}
      controlsLabel={detailsLabel}
      entries={chart.entries}
      hidden={hidden}
      onHiddenChange={onHiddenChange}
      other={other}
      title={title}
      weights={chart.weights}
    >
      <UsageChart chart={chart} hidden={hidden} valueFormatter={valueFormatter} />
    </ChartSection>
  );
}

export function UsageChart({ chart, hidden, valueFormatter }: { chart: UsageChartModel; hidden: Set<string>; valueFormatter: (value: number) => string }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const areaBoundaryStyles = useAreaBoundaryStyles();
  const calloutStyles = useCalloutStyles();
  const chartRootStyles = useChartFrame();
  const { visibleData, resolveCallout } = useFluentSeriesPlot(chart.entries, chart.plot.data, hidden);
  const bucketByTime = useMemo(
    () => new Map(chart.buckets.map(bucket => [bucket.date.getTime(), bucket])),
    [chart.buckets],
  );
  const labelByTime = useMemo(
    () => new Map(chart.buckets.map(bucket => [bucket.date.getTime(), bucket.label])),
    [chart.buckets],
  );

  // Zero-height area segments only preserve stack position. A line point at 0%
  // is a measured value and remains visible in its callout.
  const { focusCallout, pointerCallout } = resolveCallout((time: number, rawRows: FluentChartCalloutRow[]) => {
    const rows = (chart.plot.form === 'area' ? rawRows.filter(row => row.value > 0) : rawRows)
      .toSorted((left, right) => right.value - left.value);
    if (rows.length === 0) return null;
    const bucketDetails = chart.kind === 'token' ? chart.details.get(bucketByTime.get(time)?.key ?? '') : undefined;
    const title = formatCalloutTitle(new Date(time), labelByTime, locale);
    return (
      <div className={`grid max-w-[min(650px,calc(100vw-48px))] min-w-[220px] gap-1 overflow-hidden ${bucketDetails ? calloutStyles.tokens : ''}`}>
        {bucketDetails ? (
          <ChartCalloutTable
            columns={TOKEN_CALLOUT_COLUMNS.map(key => ({ key, label: t(`monitoring.usage.callout.${key}`) }))}
            rows={rows.flatMap(({ color, entry }) => {
              const counters = bucketDetails.get(entry.id);
              if (!counters) return [];
              const summary = summarizeCounters(counters);
              return [{
                color,
                key: entry.id,
                label: entry.label,
                values: [
                  formatCount(summary.requests, locale),
                  formatUsd(summary.cost),
                  formatCompactDecimalCount(summary.total, locale),
                  formatCompactDecimalCount(summary.cacheRead, locale),
                  formatRatePercent(summary.cachedRate),
                  formatCompactDecimalCount(summary.prefill, locale),
                  formatCompactDecimalCount(summary.output, locale),
                ],
              }];
            })}
            title={title}
          />
        ) : (
          <ChartCalloutTable
            columns={[{ key: 'requests', label: t('monitoring.usage.callout.requests') }]}
            rows={rows.map(({ color, entry, value }) => ({ color, key: entry.id, label: entry.label, values: [valueFormatter(value)] }))}
            title={title}
          />
        )}
      </div>
    );
  });

  const hasData = visibleData.lineChartData?.some(series => series.data.length > 0) ?? false;

  return (
    <ChartHost className={areaBoundaryStyles.root} emptyText={t('monitoring.usage.empty')} hasData={hasData}>
      {({ element, size }) => {
        const tickCount = chartTickCount(chartPlotWidth(size.width), chart.buckets.length <= 24 ? 6 : 7);
        const tickValues = chartTickValues(chart.buckets, tickCount).map(bucket => bucket.date);

        const renderedChart = chart.plot.form === 'area' ? (
          <StackedAreaChart
            customDateTimeFormatter={formatAxisDate}
            data={visibleData}
            enablePerfOptimization
            height={size.height}
            hideLegend
            margins={chartMargins}
            mode="tonexty"
            onRenderCalloutPerStack={focusCallout}
            styles={chartRootStyles}
            tickValues={tickValues}
            width={size.width}
            yAxisTickFormat={valueFormatter}
            yMinValue={0}
          />
        ) : (
          <LineChart
            customDateTimeFormatter={formatAxisDate}
            data={visibleData}
            enablePerfOptimization
            height={size.height}
            hideLegend
            margins={chartMargins}
            onRenderCalloutPerStack={focusCallout}
            styles={chartRootStyles}
            tickValues={tickValues}
            width={size.width}
            yAxisTickFormat={valueFormatter}
            yMaxValue={100}
            yMinValue={0}
          />
        );
        return (
          <FluentChartPlot data={visibleData} element={element} end={chart.buckets.at(-1)!.date.getTime()} form={chart.plot.form} renderCallout={pointerCallout} size={size} start={chart.buckets[0]!.date.getTime()}>
            {renderedChart}
          </FluentChartPlot>
        );
      }}
    </ChartHost>
  );
}

// Fluent emits each stacked band right after its own boundary line, and the
// band's top edge is that line, so every band paints over the stroke it was
// meant to be capped by. Moving the lines to the end of the series group is the
// paint order the boundary rule above assumes. The reorder is driven by the
// mutations it repairs rather than by a render or a frame tick, so each
// re-emission of the group is answered before the browser paints it.
function StackedAreaChart(chartProps: ComponentProps<typeof AreaChart>) {
  const elementRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = elementRef.current!;
    const raiseBoundaries = () => {
      const lines = [...element.querySelectorAll<SVGPathElement>('path[id*="-line-"]')];
      const group = lines[0]?.parentElement;
      if (!group) return;
      // Sorting by the series index the id carries is the fixed point: appending
      // the lines in the order they are found reverses them on every pass, which
      // flips which colour wins wherever two boundaries coincide. The lowest
      // series ends up last and stays on top however this pass finds them.
      const raised = lines.toSorted((a, b) => Number.parseInt(b.id, 10) - Number.parseInt(a.id, 10));
      // The observer sees its own appends, so a pass with nothing to do moves
      // nothing at all.
      const tail = [...group.children].slice(-raised.length);
      if (tail.every((node, index) => node === raised[index])) return;
      for (const line of raised) group.append(line);
    };
    raiseBoundaries();
    const observer = new MutationObserver(raiseBoundaries);
    observer.observe(element, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);

  return <div className="h-full" ref={elementRef}><AreaChart {...chartProps} /></div>;
}
