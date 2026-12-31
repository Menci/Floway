import type { ChartProps, CustomizedCalloutData } from '@fluentui/react-charts';
import { useEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type ReactElement, type ReactNode } from 'react';

import { AssumedChartHover } from './assumed-hover';
import { chartMargins, chartPlotWidth } from './layout';
import { chartHoverPointer, LinkedChartAssumedHover, nearestChartPoint, useLinkedChartHover, type AssumedChartHover as ChartHover, type ChartHoverPointer } from './linked-hover';
import { FluentChartPointMarkers } from './point-markers';
import type { ChartSeries } from './series-legends';
import { visibleSeriesData } from './series-selection';
import type { ElementSize } from './use-element-size';
import { makeStyles } from '@floway-dev/web-winui';

export interface FluentChartCalloutRow {
  entry: ChartSeries;
  color: string;
  value: number;
}

// A Fluent chart keeps its own focus state across a query switch, so it can ask
// for a callout carrying legends from the dataset it just replaced. Such a row
// is dropped rather than substituted so a table describing the data never names
// a series the data does not have.
export const useFluentSeriesPlot = (
  entries: readonly ChartSeries[],
  data: ChartProps,
  hidden: ReadonlySet<string>,
) => {
  const entryByLegend = useMemo(() => new Map(entries.map(entry => [entry.legend, entry])), [entries]);
  const visibleData = useMemo(() => visibleSeriesData(entries, data, hidden), [data, entries, hidden]);
  const resolveCallout = <T extends ReactNode>(render: (time: number, rows: FluentChartCalloutRow[]) => T) => ({
    focusCallout: (callout?: CustomizedCalloutData) => callout
      ? render(
          callout.x instanceof Date ? callout.x.getTime() : Number(callout.x),
          callout.values.flatMap(value => {
            const entry = entryByLegend.get(value.legend);
            return entry ? [{ entry, color: value.color, value: Number(value.y) }] : [];
          }),
        )
      : null,
    pointerCallout: (time: number) => render(
      time,
      visibleData.lineChartData?.flatMap(series => {
        const entry = entryByLegend.get(series.legend);
        const point = series.data.find(candidate => candidate.x instanceof Date && candidate.x.getTime() === time);
        return entry && point && series.color !== undefined
          ? [{ entry, color: series.color, value: Number(point.y) }]
          : [];
      }) ?? [],
    ),
  });
  return { visibleData, resolveCallout };
};

const usePlotStyles = makeStyles({
  // The focused point's callout, once the pointer has taken over.
  root: { '&[data-chart-answers="pointer"] .fui-PopoverSurface': { display: 'none' } },
});

// Fluent answers every pointer move by rendering the whole chart again: each
// curve and each point of each series, which with dozens of series takes several
// frames. So its chart takes no pointer events, and this draws the hover over
// it, where a move within one point only moves the callout. Focus stays with
// Fluent, which shows the callout of the focused point itself.
export function FluentChartPlot({ children, data, element, end, form, margins = chartMargins, renderCallout, size, start }: {
  /** The Fluent chart of `data`. */
  children: ReactElement;
  data: ChartProps;
  element: HTMLElement;
  /** The times at the ends of the x axis. */
  end: number;
  form: 'area' | 'line';
  margins?: { top: number; right: number; bottom: number; left: number } | undefined;
  renderCallout: (time: number) => ReactNode;
  size: ElementSize;
  start: number;
}) {
  const styles = usePlotStyles();
  const [plot, setPlot] = useState<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(false);
  const { pointerStore, report } = useLinkedChartHover();
  const hover = useMemo<ChartHover>(() => ({ getPointer: pointerStore.getSnapshot, subscribe: pointerStore.subscribe }), [pointerStore]);
  // A line form drops the buckets a series has no reading in, so the times the
  // plot can answer for are the ones its series actually carry.
  const times = useMemo(() => [...new Set(data.lineChartData?.flatMap(series =>
    series.data.flatMap(point => point.x instanceof Date ? [point.x.getTime()] : [])) ?? [])].sort((left, right) => left - right), [data]);

  const width = size.width - margins.left - margins.right;
  const xOf = (time: number) => margins.left + (end === start ? 0.5 : (time - start) / (end - start)) * width;
  // A pointer is a share of the plot of `chartMargins`, whatever this one's are.
  const pointerX = (pointer: ChartHoverPointer) => chartMargins.left + pointer.xRatio * chartPlotWidth(size.width);
  const timeAt = (pointer: ChartHoverPointer) =>
    nearestChartPoint(times, start + (pointerX(pointer) - margins.left) / width * (end - start), time => time);

  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    const pointer = chartHoverPointer(element, event.clientX, event.clientY);
    const x = pointerX(pointer);
    const y = pointer.yRatio * size.height;
    const inside = x >= margins.left && x <= size.width - margins.right && y >= margins.top && y <= size.height - margins.bottom;
    if (inside) setFocused(false);
    if (inside || !focused) report(inside ? pointer : null);
  };
  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    const time = event.target instanceof SVGElement ? event.target.dataset.chartPointTime : undefined;
    if (time === undefined) return;
    setFocused(true);
    report({ xRatio: (xOf(Number(time)) - chartMargins.left) / chartPlotWidth(size.width), yRatio: 0.5 });
  };
  const handleBlur = () => {
    if (!focused) return;
    setFocused(false);
    report(null);
  };

  return (
    <div
      className={`${styles.root} relative h-full`}
      data-chart-answers={focused ? 'focus' : 'pointer'}
      onBlur={handleBlur}
      onFocus={handleFocus}
      onMouseLeave={() => { if (!focused) report(null); }}
      onMouseMove={handleMouseMove}
    >
      <div className="pointer-events-none h-full" ref={setPlot}>{children}</div>
      {plot !== null && <FluentChartPointMarkers data={data} element={plot} form={form} />}
      {plot !== null && !focused && (
        <LinkedChartAssumedHover hover={hover} resolve={timeAt}>
          {time => <>
            <ActivePoints element={plot} time={time} />
            <AssumedChartHover bottom={margins.bottom} element={element} pointerStore={pointerStore} top={margins.top} x={xOf(time)}>
              {renderCallout(time)}
            </AssumedChartHover>
          </>}
        </LinkedChartAssumedHover>
      )}
    </div>
  );
}

// Marks the circles that ./point-markers.tsx dated, for ./frame-styles.ts to paint.
function ActivePoints({ element, time }: { element: HTMLElement; time: number }) {
  const marked = useRef<SVGCircleElement[]>([]);
  useEffect(() => {
    marked.current = [...element.querySelectorAll<SVGCircleElement>(`circle[data-chart-point-time="${time}"]`)];
    for (const circle of marked.current) circle.dataset.chartPointActive = '';
    return () => {
      for (const circle of marked.current) delete circle.dataset.chartPointActive;
    };
  }, [element, time]);
  return null;
}
