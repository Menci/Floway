import { LineChart, type ChartProps } from '@fluentui/react-charts';
import { act, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FluentChartPlot } from '../src/fluent-plot';
import { ChartHost } from '../src/host';
import { chartMargins, chartTickCount } from '../src/layout';
import { LinkedChartHoverProvider } from '../src/linked-hover';
import { chartTickValues } from '../src/time';
import { renderInApp } from '@floway-dev/web-winui/testing';

const HOUR = 3_600_000;
const START = Date.UTC(2026, 11, 14);
const WIDTH = 720;
const PLOT_WIDTH = WIDTH - chartMargins.left - chartMargins.right;

it('retains the time endpoints on narrow plots even for short series', () => {
  const buckets = Array.from({ length: 7 }, (_, i) => ({ date: new Date(START + i * HOUR) }));
  expect(chartTickValues(buckets, chartTickCount(220))).toEqual([buckets[0], buckets[6]]);
  expect(chartTickValues(buckets.slice(0, 1), chartTickCount(220))).toEqual([buckets[0]]);
});

const data: ChartProps = {
  lineChartData: ['one', 'two'].map((legend, series) => ({
    legend,
    color: '#3b82f6',
    lineOptions: { mode: 'lines+markers' as const },
    data: [0, 1, 2, 3, 4].map(hour => ({ x: new Date(START + hour * HOUR), y: 10 + series * 10 + hour })),
  })),
};

const drawn = vi.fn();
function Drawing() {
  drawn();
  return <LineChart data={data} height={320} hideLegend margins={chartMargins} width={WIDTH} />;
}

const callout = vi.fn((time: number) => <span data-testid="callout">{(time - START) / HOUR}</span>);
const plot = <ChartHost className="" emptyText="" hasData>
  {({ element, size }) => (
    <FluentChartPlot data={data} element={element} end={START + 4 * HOUR} form="line" renderCallout={callout} size={size} start={START}>
      <Drawing />
    </FluentChartPlot>
  )}
</ChartHost>;

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, WIDTH, 320));
});
afterEach(() => {
  vi.restoreAllMocks();
  drawn.mockClear();
  callout.mockClear();
});

const show = async (ui = plot) => {
  const { container } = renderInApp(ui);
  await waitFor(() => expect(container.querySelector('circle[data-chart-point-time]')).not.toBeNull());
  const surfaces = [...container.querySelectorAll<HTMLElement>('[data-chart-answers]')];
  return {
    surfaces,
    callouts: () => surfaces.map(surface => surface.querySelector('[data-testid="callout"]')?.textContent ?? null),
    active: () => [...surfaces[0]!.querySelectorAll<SVGCircleElement>('circle[data-chart-point-active]')].map(circle => (Number(circle.dataset.chartPointTime) - START) / HOUR),
    moveTo: (ratio: number, y = 100) => fireEvent.mouseMove(surfaces[0]!, { clientX: chartMargins.left + ratio * PLOT_WIDTH, clientY: y }),
  };
};

it('answers the pointer without drawing the chart again', async () => {
  const { active, callouts, moveTo } = await show();
  drawn.mockClear();

  moveTo(0.5);
  expect(callouts()).toEqual(['2']);
  expect(active()).toEqual([2, 2]);
  const asked = callout.mock.calls.length;
  moveTo(0.52);
  moveTo(0.55);
  expect(callout).toHaveBeenCalledTimes(asked);

  // Up to the very end of the plot, and nowhere beyond it.
  moveTo(1);
  expect(callouts()).toEqual(['4']);
  expect(active()).toEqual([4, 4]);
  moveTo(1.01);
  expect(callouts()).toEqual([null]);
  expect(active()).toEqual([]);
  expect(drawn).not.toHaveBeenCalled();
});

it('shows the same point in a linked chart, and nothing once the pointer has left', async () => {
  const { callouts, moveTo, surfaces } = await show(<LinkedChartHoverProvider>{plot}{plot}</LinkedChartHoverProvider>);
  moveTo(0.25);
  expect(callouts()).toEqual(['1', '1']);
  fireEvent.mouseLeave(surfaces[0]!);
  expect(callouts()).toEqual([null, null]);
});

it('leaves a focused point to the chart until the pointer moves', async () => {
  const { callouts, moveTo, surfaces } = await show(<LinkedChartHoverProvider>{plot}{plot}</LinkedChartHoverProvider>);
  const circle = surfaces[0]!.querySelector<SVGCircleElement>(`circle[data-chart-point-time="${START + 3 * HOUR}"]`)!;
  act(() => circle.focus());
  expect(surfaces[0]!.dataset.chartAnswers).toBe('focus');
  expect(callouts()).toEqual([null, '3']);

  moveTo(0);
  expect(surfaces[0]!.dataset.chartAnswers).toBe('pointer');
  expect(getComputedStyle(surfaces[0]!.querySelector('.fui-PopoverSurface')!).display).toBe('none');
  expect(callouts()).toEqual(['0', '0']);

  act(() => circle.blur());
  expect(callouts()).toEqual(['0', '0']);
});
