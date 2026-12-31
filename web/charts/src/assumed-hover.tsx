import { useMemo, type ReactNode } from 'react';

import { ChartCalloutPopover, chartPlotCalloutTarget } from './callout-popover';
import type { ChartHoverPointerStore } from './linked-hover';

// The cursor line states where the other chart is hovering, so it stands on its
// own wherever that position lands in this plot. The popover is the part that
// can have nothing to say -- a point the dataset has no reading for -- and it is
// left off then, matching a native hover, which keeps its vertical line and lets
// the frame's own rule hide the empty callout.
export function AssumedChartHover({ bottom, children, element, pointerStore, top, x }: {
  bottom: number;
  children?: ReactNode | undefined;
  element: HTMLElement;
  pointerStore: ChartHoverPointerStore;
  top: number;
  x: number;
}) {
  const target = useMemo(
    () => chartPlotCalloutTarget(element, pointerStore, x, top, bottom),
    [bottom, element, pointerStore, top, x],
  );
  return <>
    <div
      aria-hidden="true"
      className="absolute pointer-events-none border-0 border-l border-dashed border-fui-divider"
      data-chart-assumed-hover-cursor=""
      style={{ bottom, left: x, top }}
    />
    {children == null ? null : <ChartCalloutPopover pointerStore={pointerStore} target={target}>{children}</ChartCalloutPopover>}
  </>;
}
