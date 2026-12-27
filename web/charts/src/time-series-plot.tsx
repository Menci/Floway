import { area, curveMonotoneX, line } from 'd3-shape';
import { memo, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

import { ChartCalloutPopover } from './callout-popover';
import { chartTickStyle } from './frame-styles';
import { chartMargins, chartPlotWidth, chartTickCount } from './layout';
import { chartHoverPointer, chartPointerOffset, nearestChartPoint, type ChartHoverPointer, type ChartHoverPointerStore } from './linked-hover';
import { seriesRunBoundaryPoints } from './point-markers';
import type { ElementSize } from './use-element-size';

export interface TimeSeriesAxis {
  id: string;
  domain: readonly [number, number];
  ticks: readonly number[];
  formatTick: (value: number) => string;
}

export interface TimeSeriesPlotSeries {
  id: string;
  axisId: string;
  color: string;
  form: 'area' | 'line';
  hidden?: boolean | undefined;
  values: readonly (number | undefined)[];
}

interface PlotPoint {
  index: number;
  x: number;
  y: number;
}

interface ActiveHover {
  source: 'pointer' | 'keyboard';
  index: number;
}

// Scales any finite domain without overflowing on wide magnitudes like
// `[-1e308, 1e308]` (where `d1 - d0` reaches Infinity) or underflowing on
// subnormal domains like `[-Number.MIN_VALUE, Number.MIN_VALUE]` (where
// halving first rounds to zero).
const normalizeLinear = (value: number, d0: number, d1: number): number => {
  if (d1 === d0) return 0;
  const span = d1 - d0;
  if (Number.isFinite(span)) {
    const delta = value - d0;
    if (Number.isFinite(delta)) return delta / span;
  }
  return (value / 2 - d0 / 2) / (d1 / 2 - d0 / 2);
};

const lineGenerator = line<PlotPoint>()
  .x(point => point.x)
  .y(point => point.y)
  .curve(curveMonotoneX);

const areaPathFor = (points: readonly PlotPoint[], baselineY: number): string | null =>
  points.length < 2
    ? null
    : area<PlotPoint>()
        .x(point => point.x)
        .y0(baselineY)
        .y1(point => point.y)
        .curve(curveMonotoneX)(points);

interface PlotFrame {
  axes: readonly TimeSeriesAxis[];
  end: number;
  size: ElementSize;
  start: number;
}

const plotGeometry = ({ axes, end, size, start }: PlotFrame) => {
  const plotLeft = chartMargins.left;
  const plotTop = chartMargins.top;
  const plotWidth = chartPlotWidth(size.width);
  const plotHeight = Math.max(0, size.height - chartMargins.top - chartMargins.bottom);
  const plotBottom = plotTop + plotHeight;
  return {
    plotLeft,
    plotTop,
    plotWidth,
    plotRight: plotLeft + plotWidth,
    plotHeight,
    plotBottom,
    axisFor: (axisId: string): TimeSeriesAxis => {
      const axis = axes.find(candidate => candidate.id === axisId);
      if (axis === undefined) throw new RangeError(`Unknown time-series axis: ${axisId}`);
      return axis;
    },
    xOf: (timestamp: number) => plotLeft + (end === start ? 0.5 : normalizeLinear(timestamp, start, end)) * plotWidth,
    yOf: (value: number, domain: readonly [number, number]) => plotBottom - normalizeLinear(value, domain[0], domain[1]) * plotHeight,
  };
};

// Everything but the hover, which would otherwise draw every curve again at each
// point the pointer crosses.
const PlotDrawing = memo(function PlotDrawing({ formatXTick, series, timestamps, ...frame }: PlotFrame & {
  formatXTick: (timestamp: number) => string;
  series: readonly TimeSeriesPlotSeries[];
  timestamps: readonly number[];
}) {
  const { axisFor, plotBottom, plotLeft, plotRight, plotWidth, xOf, yOf } = plotGeometry(frame);
  const primaryAxis = frame.axes[0];
  const tickCount = chartTickCount(plotWidth);
  const xTicks = Array.from({ length: tickCount }, (_, index) => frame.start + (frame.end - frame.start) * index / (tickCount - 1));
  const visibleSeries = series.filter(item => item.hidden !== true);
  return <>
    {primaryAxis !== undefined && (
      <g aria-hidden="true" data-chart-grid="">
        {primaryAxis.ticks.map((tick, index) => {
          const y = yOf(tick, primaryAxis.domain);
          return (
            <line
              key={index}
              stroke="var(--colorNeutralForeground1)"
              strokeOpacity={0.2}
              strokeWidth={1}
              x1={plotLeft}
              x2={plotRight}
              y1={y}
              y2={y}
            />
          );
        })}
      </g>
    )}

    <g data-chart-x-axis="">
      {xTicks.map((tick, index) => (
        <g className="tick" key={index}>
          <text
            dy="0.71em"
            style={chartTickStyle}
            textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}
            x={xOf(tick)}
            y={plotBottom + 10}
          >
            {formatXTick(tick)}
          </text>
        </g>
      ))}
    </g>

    {primaryAxis !== undefined && (
      <g data-chart-y-axis={primaryAxis.id}>
        {primaryAxis.ticks.map((tick, index) => (
          <g className="tick" key={index}>
            <text
              dominantBaseline="central"
              style={chartTickStyle}
              textAnchor="end"
              x={plotLeft - 8}
              y={yOf(tick, primaryAxis.domain)}
            >
              {primaryAxis.formatTick(tick)}
            </text>
          </g>
        ))}
      </g>
    )}

    <g data-chart-series-layer="">
      {visibleSeries.map(item => {
        const axis = axisFor(item.axisId);
        const points: PlotPoint[] = [];
        for (let index = 0; index < timestamps.length; index += 1) {
          const value = item.values[index];
          if (value === undefined) continue;
          points.push({ index, x: xOf(timestamps[index]!), y: yOf(value, axis.domain) });
        }
        if (points.length === 0) return null;
        const linePath = lineGenerator(points);
        const baselineValue = Math.min(axis.domain[1], Math.max(axis.domain[0], 0));
        const areaPath = item.form === 'area' ? areaPathFor(points, yOf(baselineValue, axis.domain)) : null;
        const markers = seriesRunBoundaryPoints(item.values);
        return (
          <g data-chart-series={item.id} key={item.id}>
            {areaPath !== null && (
              <path
                d={areaPath}
                data-chart-series-area={item.id}
                fill={item.color}
                fillOpacity={0.16}
                stroke="none"
              />
            )}
            {linePath !== null && (
              <path
                d={linePath}
                data-chart-series-curve={item.id}
                data-chart-series-form={item.form}
                fill="none"
                stroke={item.color}
                strokeWidth={2}
              />
            )}
            {points.filter(point => markers[point.index]).map(point => (
              <circle
                cx={point.x}
                cy={point.y}
                data-chart-point-marker="boundary"
                fill={item.color}
                key={point.index}
                r={2}
                stroke={item.color}
                strokeWidth={1.5}
              />
            ))}
          </g>
        );
      })}
    </g>
  </>;
});

export function TimeSeriesPlot({
  ariaLabel,
  axes,
  element,
  end,
  formatXTick,
  onActiveChange,
  onPointerMove,
  pointerStore,
  renderCallout,
  series,
  size,
  start,
  timestamps,
}: {
  ariaLabel: string;
  axes: readonly TimeSeriesAxis[];
  element: HTMLElement;
  end: number;
  formatXTick: (timestamp: number) => string;
  onActiveChange?: ((active: boolean) => void) | undefined;
  onPointerMove?: ((pointer: ChartHoverPointer | null) => void) | undefined;
  pointerStore: ChartHoverPointerStore;
  renderCallout: (index: number) => ReactNode;
  series: readonly TimeSeriesPlotSeries[];
  size: ElementSize;
  start: number;
  timestamps: readonly number[];
}) {
  const [active, setActive] = useState<ActiveHover | null>(null);

  const geometry = useMemo(() => plotGeometry({ axes, end, size, start }), [axes, end, size, start]);
  const { axisFor, plotBottom, plotHeight, plotLeft, plotRight, plotTop, plotWidth, xOf, yOf } = geometry;

  const indexedTimestamps = useMemo(
    () => timestamps.map((timestamp, index) => ({ index, timestamp })),
    [timestamps],
  );

  const resolvedActiveIndex = active !== null && active.index < timestamps.length ? active.index : null;
  const activeX = resolvedActiveIndex === null ? 0 : xOf(timestamps[resolvedActiveIndex]!);

  const calloutTarget = useMemo(() => ({
    getBoundingClientRect: () => {
      const rect = element.getBoundingClientRect();
      const pointer = pointerStore.getSnapshot();
      const offset = pointer === null ? null : chartPointerOffset(pointer, rect);
      return new DOMRect(
        rect.left + (offset?.x ?? activeX),
        rect.top + (offset?.y ?? plotTop + plotHeight / 2),
        0,
        0,
      );
    },
  }), [activeX, element, plotHeight, plotTop, pointerStore]);

  const clearHover = () => {
    setActive(null);
    onActiveChange?.(false);
    onPointerMove?.(null);
  };

  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    if (timestamps.length === 0 || plotWidth <= 0 || plotHeight <= 0) return;
    const rect = element.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    if (localX < plotLeft || localX > plotRight || localY < plotTop || localY > plotBottom) {
      if (active?.source === 'pointer') clearHover();
      return;
    }
    const pointer = chartHoverPointer(element, event.clientX, event.clientY);
    const time = start + pointer.xRatio * (end - start);
    const nearest = nearestChartPoint(indexedTimestamps, time, item => item.timestamp);
    if (nearest === null) return;
    setActive(current => current?.source === 'pointer' && current.index === nearest.index
      ? current
      : { source: 'pointer', index: nearest.index });
    onActiveChange?.(true);
    onPointerMove?.(pointer);
  };

  const handleMouseLeave = () => {
    if (active?.source === 'pointer') clearHover();
  };

  const handleBlur = () => {
    if (active?.source === 'keyboard') clearHover();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (timestamps.length === 0) return;
    let nextIndex: number | null;
    switch (event.key) {
    case 'ArrowRight':
      nextIndex = resolvedActiveIndex === null ? 0 : Math.min(timestamps.length - 1, resolvedActiveIndex + 1);
      break;
    case 'ArrowLeft':
      nextIndex = resolvedActiveIndex === null ? timestamps.length - 1 : Math.max(0, resolvedActiveIndex - 1);
      break;
    case 'Home':
      nextIndex = 0;
      break;
    case 'End':
      nextIndex = timestamps.length - 1;
      break;
    case 'Escape':
      nextIndex = null;
      break;
    default:
      return;
    }
    event.preventDefault();
    if (nextIndex === null) {
      clearHover();
      return;
    }
    setActive({ source: 'keyboard', index: nextIndex });
    onActiveChange?.(true);
    const ratio = end === start ? 0.5 : normalizeLinear(timestamps[nextIndex]!, start, end);
    onPointerMove?.({ xRatio: ratio, yRatio: 0.5 });
  };

  const visibleSeries = series.filter(item => item.hidden !== true);
  const activeCallout = resolvedActiveIndex === null ? null : renderCallout(resolvedActiveIndex);

  return (
    <div
      aria-label={ariaLabel}
      className="winui-focus-rect relative"
      data-chart-plot=""
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      onMouseLeave={handleMouseLeave}
      onMouseMove={handleMouseMove}
      role="application"
      style={{ height: size.height, width: size.width }}
      tabIndex={0}
    >
      <svg className="block overflow-visible" height={size.height} width={size.width}>
        <PlotDrawing axes={axes} end={end} formatXTick={formatXTick} series={series} size={size} start={start} timestamps={timestamps} />

        {resolvedActiveIndex !== null && (
          <g aria-hidden="true" data-chart-hover-layer="">
            <line
              data-chart-hover-cursor=""
              stroke="var(--colorNeutralStroke1)"
              strokeDasharray="5,5"
              strokeWidth={1}
              x1={activeX}
              x2={activeX}
              y1={plotTop}
              y2={plotBottom}
            />
            {visibleSeries.map(item => {
              const axis = axisFor(item.axisId);
              const value = item.values[resolvedActiveIndex];
              if (value === undefined) return null;
              return (
                <circle
                  cx={activeX}
                  cy={yOf(value, axis.domain)}
                  data-chart-active-dot={item.id}
                  fill={item.color}
                  key={item.id}
                  r={4}
                  stroke="var(--colorNeutralBackground1)"
                  strokeWidth={1.5}
                />
              );
            })}
          </g>
        )}
      </svg>

      {activeCallout !== null && (
        <ChartCalloutPopover pointerStore={pointerStore} target={calloutTarget}>
          {activeCallout}
        </ChartCalloutPopover>
      )}
    </div>
  );
}
