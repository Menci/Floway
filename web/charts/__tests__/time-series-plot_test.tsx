import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { LinkedChartHoverProvider, useLinkedChartHover, type ChartHoverPointer } from '../src/linked-hover';
import { TimeSeriesPlot, type TimeSeriesAxis, type TimeSeriesPlotSeries } from '../src/time-series-plot';
import { renderInApp } from '@floway-dev/web-winui/testing';

beforeEach(() => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 320)));
afterEach(() => vi.restoreAllMocks());

function Harness({
  axes,
  end = 60_000,
  onPointer,
  series,
  start = 0,
  timestamps,
}: {
  axes: readonly TimeSeriesAxis[];
  end?: number;
  onPointer?: (pointer: ChartHoverPointer | null) => void;
  series: readonly TimeSeriesPlotSeries[];
  start?: number;
  timestamps: readonly number[];
}) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const linkedHover = useLinkedChartHover();
  return (
    <div ref={setElement} style={{ height: 320, width: 720 }}>
      {element !== null && (
        <TimeSeriesPlot
          ariaLabel="Telemetry"
          axes={axes}
          element={element}
          end={end}
          formatXTick={ts => `${ts / 1_000}s`}
          onPointerMove={pointer => { linkedHover.report(pointer); onPointer?.(pointer); }}
          pointerStore={linkedHover.pointerStore}
          renderCallout={index => <div>{`t=${timestamps[index]}`}</div>}
          series={series}
          size={{ width: 720, height: 320 }}
          start={start}
          timestamps={timestamps}
        />
      )}
    </div>
  );
}

it('renders area fills under lines, bridges null gaps, and marks only run boundaries', () => {
  const axes: TimeSeriesAxis[] = [
    { id: 'pct', domain: [0, 100], ticks: [0, 50, 100], formatTick: value => `${value}%` },
    { id: 'usd', domain: [0, 10], ticks: [0, 5, 10], formatTick: value => `$${value}` },
  ];
  const series: TimeSeriesPlotSeries[] = [
    { id: 'quota', axisId: 'pct', color: '#2563eb', form: 'area', values: [20, 20, 20, 80] },
    { id: 'cost', axisId: 'usd', color: '#dc2626', form: 'line', values: [2, undefined, undefined, 8] },
    { id: 'hidden', axisId: 'usd', color: '#16a34a', form: 'line', hidden: true, values: [1, 2, 3, 4] },
  ];
  const view = renderInApp(
    <LinkedChartHoverProvider>
      <Harness axes={axes} series={series} timestamps={[0, 20_000, 40_000, 60_000]} />
    </LinkedChartHoverProvider>,
  );

  expect(view.container.querySelectorAll('[data-chart-y-axis]')).toHaveLength(1);
  expect(view.container.querySelector('[data-chart-y-axis="pct"]')!.textContent).toBe('0%50%100%');
  expect(view.container.querySelectorAll('[data-chart-series-area]')).toHaveLength(1);
  expect(view.container.querySelectorAll('[data-chart-series-curve]')).toHaveLength(2);
  // Quota has values [20, 20, 20, 80] -> boundary markers at indices 0, 2, 3 (index 1 is flat interior).
  expect(view.container.querySelectorAll('[data-chart-series="quota"] [data-chart-point-marker="boundary"]')).toHaveLength(3);
  // Cost bridges the undefined gap between 0 and 60_000 with one continuous curve and 2 boundary dots.
  const costCurve = view.container.querySelector('[data-chart-series-curve="cost"]')!.getAttribute('d')!;
  expect(costCurve.match(/M/g)).toHaveLength(1);
  expect(view.container.querySelectorAll('[data-chart-series="cost"] [data-chart-point-marker="boundary"]')).toHaveLength(2);
});

it('tracks pointer hover inside the plot bounds and clears in margins or on leave', () => {
  const reported: Array<ChartHoverPointer | null> = [];
  const axes: TimeSeriesAxis[] = [
    { id: 'pct', domain: [0, 100], ticks: [0, 100], formatTick: value => `${value}%` },
  ];
  const series: TimeSeriesPlotSeries[] = [
    { id: 'quota', axisId: 'pct', color: '#2563eb', form: 'line', values: [10, 50, 90] },
  ];
  const view = renderInApp(
    <LinkedChartHoverProvider>
      <Harness axes={axes} onPointer={pointer => reported.push(pointer)} series={series} timestamps={[0, 30_000, 60_000]} />
    </LinkedChartHoverProvider>,
  );
  const plot = screen.getByRole('application', { name: 'Telemetry' });

  // Plot spans x=[54, 700], y=[16, 278]. Middle is x=377, y=147 -> nearest timestamp is 30_000.
  fireEvent.mouseMove(plot, { clientX: 377, clientY: 147 });
  expect(screen.getByRole('status').textContent).toContain('t=30000');
  expect(view.container.querySelector('[data-chart-hover-cursor]')).not.toBeNull();
  expect(view.container.querySelectorAll('[data-chart-active-dot]')).toHaveLength(1);
  expect(reported.at(-1)?.xRatio).toBeCloseTo(0.5);

  // Moving into the left axis margin clears pointer hover.
  fireEvent.mouseMove(plot, { clientX: 10, clientY: 147 });
  expect(screen.queryByRole('status')).toBeNull();
  expect(reported.at(-1)).toBeNull();

  // Re-entering and leaving clears hover cleanly.
  fireEvent.mouseMove(plot, { clientX: 700, clientY: 147 });
  expect(screen.getByRole('status').textContent).toContain('t=60000');
  fireEvent.mouseLeave(plot);
  expect(screen.queryByRole('status')).toBeNull();
  expect(reported.at(-1)).toBeNull();
});

it('steps through timestamps with keyboard navigation and clears on Escape or blur', () => {
  const reported: Array<ChartHoverPointer | null> = [];
  const axes: TimeSeriesAxis[] = [
    { id: 'pct', domain: [0, 100], ticks: [0, 100], formatTick: value => `${value}%` },
  ];
  const series: TimeSeriesPlotSeries[] = [
    { id: 'quota', axisId: 'pct', color: '#2563eb', form: 'line', values: [10, 50, 90] },
  ];
  renderInApp(
    <LinkedChartHoverProvider>
      <Harness axes={axes} onPointer={pointer => reported.push(pointer)} series={series} timestamps={[0, 30_000, 60_000]} />
    </LinkedChartHoverProvider>,
  );
  const plot = screen.getByRole('application', { name: 'Telemetry' });
  fireEvent.focus(plot);

  fireEvent.keyDown(plot, { key: 'ArrowRight' });
  expect(screen.getByRole('status').textContent).toContain('t=0');
  fireEvent.keyDown(plot, { key: 'End' });
  expect(screen.getByRole('status').textContent).toContain('t=60000');
  expect(reported.at(-1)).toEqual({ xRatio: 1, yRatio: 0.5 });
  fireEvent.keyDown(plot, { key: 'ArrowLeft' });
  expect(screen.getByRole('status').textContent).toContain('t=30000');
  fireEvent.keyDown(plot, { key: 'Home' });
  expect(screen.getByRole('status').textContent).toContain('t=0');
  fireEvent.keyDown(plot, { key: 'Escape' });
  expect(screen.queryByRole('status')).toBeNull();
  expect(reported.at(-1)).toBeNull();

  fireEvent.keyDown(plot, { key: 'ArrowLeft' });
  expect(screen.getByRole('status').textContent).toContain('t=60000');
  fireEvent.blur(plot);
  expect(screen.queryByRole('status')).toBeNull();
});
