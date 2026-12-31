import { useLayoutEffect, useRef, type ReactNode } from 'react';

import { chartCalloutSurfaceStyle } from './frame-styles';
import { chartPointerOffset, type ChartHoverPointerStore } from './linked-hover';

export interface ChartCalloutTarget { getBoundingClientRect: () => DOMRect }

export const chartPlotCalloutTarget = (
  element: HTMLElement,
  pointerStore: ChartHoverPointerStore,
  fallbackX: number,
  top: number,
  bottom: number,
): ChartCalloutTarget => ({
  getBoundingClientRect: () => {
    const rect = element.getBoundingClientRect();
    const pointer = pointerStore.getSnapshot();
    const offset = pointer === null ? null : chartPointerOffset(pointer, rect);
    return new DOMRect(
      rect.left + (offset?.x ?? fallbackX),
      rect.top + (offset?.y ?? top + (rect.height - top - bottom) / 2),
      0,
      0,
    );
  },
});

export function ChartCalloutPopover({ children, pointerStore, target }: { children: ReactNode; pointerStore: ChartHoverPointerStore; target: ChartCalloutTarget }) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  // In the top layer, since the cards the charts are in clip what they hold.
  useLayoutEffect(() => surfaceRef.current!.showPopover(), []);
  useLayoutEffect(() => {
    const surface = surfaceRef.current!;
    let frame: number | null = null;
    const position = () => {
      const point = target.getBoundingClientRect();
      const gap = 20;
      const inset = 8;
      const width = surface.offsetWidth;
      const height = surface.offsetHeight;
      const x = Math.max(inset, Math.min(point.x + (point.x + gap + width <= window.innerWidth - inset ? gap : -gap - width), window.innerWidth - inset - width));
      const y = Math.max(inset, Math.min(point.y + (point.y + gap + height <= window.innerHeight - inset ? gap : -gap - height), window.innerHeight - inset - height));
      surface.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        position();
      });
    };
    const unsubscribe = pointerStore.subscribe(schedule);
    const resizeObserver = new ResizeObserver(schedule);
    resizeObserver.observe(surface);
    position();
    return () => {
      unsubscribe();
      resizeObserver.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [pointerStore, target]);
  return <div aria-live="polite" popover="manual" ref={surfaceRef} role="status" style={{ ...chartCalloutSurfaceStyle, color: 'inherit', inset: '0 auto auto 0', margin: 0, maxHeight: 'calc(100vh - 16px)', overflow: 'hidden', position: 'fixed' }}>{children}</div>;
}
