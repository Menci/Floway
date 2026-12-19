import { AreaChart, LineChart, type ChartProps } from '@fluentui/react-charts';
import { waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { FluentChartPointMarkers } from '../src/point-markers';
import { renderInApp } from '@floway-dev/web-winui/testing';

const makeChartData = (lineMode?: 'lines+markers'): ChartProps => ({
  lineChartData: [
    {
      legend: 'gpt-5.4',
      color: '#3b82f6',
      ...(lineMode ? { lineOptions: { mode: lineMode } } : {}),
      data: [
        { x: new Date('2026-12-14T00:00:00Z'), y: 10 },
        { x: new Date('2026-12-14T01:00:00Z'), y: 10 },
        { x: new Date('2026-12-14T02:00:00Z'), y: 10 },
        { x: new Date('2026-12-14T03:00:00Z'), y: 20 },
      ],
    },
  ],
});

function AreaHarness() {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const data = makeChartData();
  return <div ref={setHost}>
    <AreaChart data={data} height={240} hideLegend width={480} />
    {host && <FluentChartPointMarkers data={data} element={host} form="area" />}
  </div>;
}

function LineHarness() {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const data = makeChartData('lines+markers');
  return <div ref={setHost}>
    <LineChart data={data} height={240} hideLegend width={480} />
    {host && <FluentChartPointMarkers data={data} element={host} form="line" />}
  </div>;
}

describe('FluentChartPointMarkers against @fluentui/react-charts DOM', () => {
  it('marks boundary and interior circles on AreaChart and reveals boundary markers', async () => {
    const { container } = renderInApp(<AreaHarness />);
    await waitFor(() => {
      const marked = container.querySelectorAll<SVGCircleElement>('circle[data-chart-point-form="area"]');
      expect(marked.length).toBe(4);
    });
    const circles = [...container.querySelectorAll<SVGCircleElement>('circle[data-chart-point-form="area"]')];
    expect(circles.map(c => c.dataset.chartPointMarker)).toEqual(['boundary', 'interior', 'boundary', 'boundary']);
    expect(circles[0]!.style.getPropertyValue('r')).toBe('2px');
    expect(circles[0]!.style.getPropertyValue('opacity')).toBe('1');
    expect(circles[1]!.style.getPropertyValue('r')).toBe('');
    expect(circles[1]!.style.getPropertyValue('opacity')).toBe('');
  });

  it('marks boundary and interior circles on LineChart and collapses interior markers', async () => {
    const { container } = renderInApp(<LineHarness />);
    await waitFor(() => {
      const marked = container.querySelectorAll<SVGCircleElement>('circle[data-chart-point-form="line"]');
      expect(marked.length).toBe(4);
    });
    const circles = [...container.querySelectorAll<SVGCircleElement>('circle[data-chart-point-form="line"]')];
    expect(circles.map(c => c.dataset.chartPointMarker)).toEqual(['boundary', 'interior', 'boundary', 'boundary']);
    expect(circles[0]!.style.getPropertyValue('r')).toBe('2px');
    expect(circles[1]!.style.getPropertyValue('r')).toBe('0');
  });
});
