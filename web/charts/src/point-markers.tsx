import type { ChartProps } from '@fluentui/react-charts';
import { useLayoutEffect } from 'react';

export const seriesRunBoundaryPoints = <T,>(values: readonly (T | null | undefined)[]): boolean[] => {
  const observed = values.flatMap((value, index) => value === null || value === undefined ? [] : [{ index, value }]);
  const markers = values.map(() => false);
  observed.forEach(({ index, value }, observedIndex) => {
    markers[index] = observedIndex === 0
      || observedIndex === observed.length - 1
      || observed[observedIndex - 1]!.value !== value
      || observed[observedIndex + 1]!.value !== value;
  });
  return markers;
};

const markFluentChartPoints = (element: HTMLElement, data: ChartProps, form: 'area' | 'line') => {
  // Fluent keeps a focusable circle (`role="option"` inside `g[role="listbox"]`)
  // for every area observation and a separate highlight circle for optimized line
  // hover. Resizing the observation circles preserves both data-point navigation
  // and pointer callouts. In `@fluentui/react-charts` 9.3.30+, unhovered area
  // circles keep a non-zero `r` attribute and hide via `opacity="0"` (while
  // legend-dimmed series set `r="0"`), so visible area boundary markers also need
  // `opacity: 1`.
  const regions = [...element.querySelectorAll<SVGGElement>('g[role="listbox"]')];
  for (const series of data.lineChartData ?? []) {
    const region = regions.find(candidate => candidate.getAttribute('aria-label')?.startsWith(`${series.legend}, `));
    if (region === undefined) continue;
    const circles = [...region.querySelectorAll<SVGCircleElement>('circle[role="option"]')];
    if (circles.length !== series.data.length) continue;
    const markers = seriesRunBoundaryPoints(series.data.map(point => point.y));
    circles.forEach((circle, index) => {
      const { x } = series.data[index]!;
      circle.dataset.chartPointTime = String(x instanceof Date ? x.getTime() : x);
      circle.dataset.chartPointForm = form;
      circle.dataset.chartPointMarker = markers[index] ? 'boundary' : 'interior';
      if (markers[index]) {
        circle.style.setProperty('r', '2px');
        circle.style.setProperty('stroke-width', '1.5px');
        if (form === 'area' && circle.getAttribute('r') !== '0') {
          circle.style.setProperty('opacity', '1');
        } else {
          circle.style.removeProperty('opacity');
        }
      } else if (form === 'line') {
        circle.style.setProperty('r', '0');
        circle.style.setProperty('stroke-width', '0');
        circle.style.removeProperty('opacity');
      } else {
        circle.style.removeProperty('r');
        circle.style.removeProperty('stroke-width');
        circle.style.removeProperty('opacity');
      }
    });
  }
};

export function FluentChartPointMarkers({ data, element, form }: { data: ChartProps; element: HTMLElement; form: 'area' | 'line' }) {
  useLayoutEffect(() => {
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        markFluentChartPoints(element, data, form);
      });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['r'] });
    schedule();
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [data, element, form]);
  return null;
}
