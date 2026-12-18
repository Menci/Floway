import { useCallback, useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { upstreamMetricsPlotRows, type UpstreamMetricsChart } from './plot';
import type { UpstreamMetricUnit } from '@floway-dev/upstream-shared';
import {
  AssumedChartHover,
  ChartCalloutTable,
  ChartHost,
  ChartSection,
  LinkedChartAssumedHover,
  TimeSeriesPlot,
  chartMargins,
  chartPlotWidth,
  colorForHue,
  formatAxisDate,
  nearestChartPoint,
  useChartFrame,
  useLinkedChartHover,
  withUniqueSeriesLegends,
  type TimeSeriesAxis,
  type TimeSeriesPlotSeries,
} from '@floway-dev/web-charts';
import { useLocale } from '@floway-dev/web-i18n';
import { formatUsdNumber, numericDate } from '@floway-dev/web-lib';

const unitAxisTieBreakers: Record<UpstreamMetricUnit, number> = {
  percent: 5,
  usd: 4,
  count: 3,
  credits: 2,
  none: 1,
};

const metricAxis = (values: readonly number[], unit: UpstreamMetricUnit) => {
  const minimum = values.reduce((bound, value) => Math.min(bound, value), 0);
  const maximum = values.reduce((bound, value) => Math.max(bound, value), unit === 'percent' ? 100 : 0);
  const upper = minimum === maximum ? maximum + 1 : maximum;
  const interval = upper / 4 - minimum / 4;
  const step = Math.max(Number.MIN_VALUE, interval >= 1 ? Math.ceil(interval) : interval);
  const ticks = [minimum < 0 ? 0 : minimum];
  if (minimum < 0) {
    while (ticks.at(-1)! > minimum) ticks.push(Math.max(minimum, ticks.at(-1)! - step));
    ticks.reverse();
  }
  while (ticks.at(-1)! < upper) ticks.push(Math.min(upper, ticks.at(-1)! + step));
  return { ticks, domain: [ticks[0]!, ticks.at(-1)!] as [number, number] };
};

export function UpstreamMetricsChartSection({ chart, start, end }: { chart: UpstreamMetricsChart; start: number; end: number }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const frameStyles = useChartFrame();
  const [visibilityOverrides, setVisibilityOverrides] = useState<Map<string, boolean>>(() => new Map());
  const hidden = useMemo(() => new Set(chart.entries
    .filter(entry => visibilityOverrides.get(entry.id) ?? chart.hiddenByDefault.has(entry.id))
    .map(entry => entry.id)), [chart.entries, chart.hiddenByDefault, visibilityOverrides]);
  const onHiddenChange = useCallback((targetHidden: Set<string>) => setVisibilityOverrides(current => {
    let next = current;
    for (const { id } of chart.entries) {
      const currentHidden = current.get(id) ?? chart.hiddenByDefault.has(id);
      const target = targetHidden.has(id);
      if (currentHidden === target) continue;
      if (next === current) next = new Map(current);
      next.set(id, target);
    }
    return next;
  }), [chart.entries, chart.hiddenByDefault]);
  const units = useMemo(() => {
    const priorities = new Map<UpstreamMetricUnit, number>();
    for (const entry of chart.entries) {
      if (hidden.has(entry.id)) continue;
      priorities.set(entry.unit, Math.max(priorities.get(entry.unit) ?? Number.NEGATIVE_INFINITY, entry.axisPriority));
    }
    return (Object.keys(unitAxisTieBreakers) as UpstreamMetricUnit[])
      .filter(unit => chart.entries.some(entry => entry.unit === unit))
      .sort((left, right) => (priorities.get(right) ?? Number.NEGATIVE_INFINITY) - (priorities.get(left) ?? Number.NEGATIVE_INFINITY) || unitAxisTieBreakers[right] - unitAxisTieBreakers[left]);
  }, [chart.entries, hidden]);
  const data = useMemo(() => upstreamMetricsPlotRows(chart, start, end), [chart, end, start]);
  const timestamps = useMemo(() => data.map(row => row.timestamp), [data]);
  const linkedHover = useLinkedChartHover();
  const [realHover, setRealHover] = useState(false);
  const axes = useMemo(() => new Map(units.map(unit => [unit, metricAxis(chart.entries.filter(entry => entry.unit === unit).flatMap(entry => data.flatMap(row => entry.id in row.values ? [row.values[entry.id]!] : [])), unit)])), [chart.entries, data, units]);
  const series = withUniqueSeriesLegends(chart.entries);
  // Areas paint under lines so filled regions never obscure line strokes.
  const drawOrder = series.toSorted((left, right) => Number(left.form === 'line') - Number(right.form === 'line'));
  if (chart.entries.length === 0) return null;
  const numberFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const formatters: Record<UpstreamMetricUnit, (value: number) => string> = {
    percent: value => `${numberFormat.format(value)}%`,
    usd: value => formatUsdNumber(value, locale, { maximumFractionDigits: 5 }),
    credits: numberFormat.format,
    count: numberFormat.format,
    none: numberFormat.format,
  };
  const plotAxes: TimeSeriesAxis[] = units.map(unit => {
    const axis = axes.get(unit)!;
    return {
      id: unit,
      domain: axis.domain,
      ticks: axis.ticks,
      formatTick: formatters[unit],
    };
  });
  const plotSeries: TimeSeriesPlotSeries[] = drawOrder.map(entry => ({
    id: entry.id,
    axisId: entry.unit,
    color: colorForHue(entry.hue),
    form: entry.form,
    hidden: hidden.has(entry.id),
    values: data.map(row => row.values[entry.id]),
  }));
  const calloutForRow = (row: (typeof data)[number]) => {
    const rows = drawOrder.flatMap(entry => {
      const value = row.values[entry.id];
      return value === undefined || hidden.has(entry.id)
        ? []
        : [{ key: entry.id, label: entry.legend, color: colorForHue(entry.hue), values: [formatters[entry.unit](value)] }];
    });
    if (rows.length === 0) return null;
    return <ChartCalloutTable
      columns={[{ key: 'value', label: t('monitoring.upstreams.value') }]}
      rows={rows}
      title={formatAxisDate(new Date(row.timestamp))}
    />;
  };
  return <ChartSection controlsLabel={chart.title} entries={series} hidden={hidden} onHiddenChange={onHiddenChange} title={chart.title}>
    <ChartHost className={frameStyles.root} emptyText={t('monitoring.upstreams.empty')} hasData={chart.entries.some(entry => !hidden.has(entry.id) && data.some(row => entry.id in row.values))}>
      {({ element, size }) => {
        const plotWidth = chartPlotWidth(size.width);
        const assumedCallout = (row: (typeof data)[number]) => {
          if (realHover) return null;
          const callout = calloutForRow(row);
          if (callout === null) return null;
          const x = chartMargins.left + (end === start ? 0.5 : (row.timestamp - start) / (end - start)) * plotWidth;
          return <AssumedChartHover bottom={chartMargins.bottom} element={element} pointerStore={linkedHover.pointerStore} top={chartMargins.top} x={x}>
            {callout}
          </AssumedChartHover>;
        };
        return <>
          <TimeSeriesPlot
            ariaLabel={chart.title}
            axes={plotAxes}
            element={element}
            end={end}
            formatXTick={timestamp => plotWidth < 240 ? numericDate(new Date(timestamp)) : formatAxisDate(new Date(timestamp))}
            onActiveChange={setRealHover}
            onPointerMove={linkedHover.report}
            pointerStore={linkedHover.pointerStore}
            renderCallout={index => calloutForRow(data[index]!)}
            series={plotSeries}
            size={size}
            start={start}
            timestamps={timestamps}
          />
          <LinkedChartAssumedHover hover={linkedHover.assumedHover} resolve={pointer => {
            const time = start + pointer.xRatio * (end - start);
            return nearestChartPoint(data, time, row => row.timestamp);
          }}>{assumedCallout}</LinkedChartAssumedHover>
        </>;
      }}
    </ChartHost>
  </ChartSection>;
}
