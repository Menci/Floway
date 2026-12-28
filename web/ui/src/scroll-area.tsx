import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { CSSProperties, PropsWithChildren } from 'react';

import { mergeClasses } from '@floway-dev/web-winui';

type OverlayScrollbarsFactory = (typeof import('overlayscrollbars'))['OverlayScrollbars'];

let overlayScrollbarsPromise: Promise<OverlayScrollbarsFactory> | null = null;

// Only load the library and its stylesheet when native scrollbars reserve
// layout width. This can vary with the user's system scrollbar settings.
const loadOverlayScrollbars = (): Promise<OverlayScrollbarsFactory> => {
  overlayScrollbarsPromise ??= Promise.all([
    import('overlayscrollbars'),
    import('./scroll-area.css'),
  ]).then(([mod]) => {
    mod.OverlayScrollbars.plugin(mod.ClickScrollPlugin);
    return mod.OverlayScrollbars;
  });
  return overlayScrollbarsPromise;
};

type ScrollAxes = 'both' | 'horizontal' | 'vertical';
// `isolate` scopes descendants' stacking indices (such as Fluent's `z-index: 1`
// focus outlines) to the scroll region so scrolled controls cannot paint over
// sibling sticky headers or toolbars outside it.
const SCROLL_AREA_HOST_CLASS = 'floway-scroll-area relative isolate overflow-hidden';

interface ScrollAreaProps extends PropsWithChildren {
  axes: ScrollAxes;
  className?: string | undefined;
  contentClassName?: string | undefined;
  noTabIndex?: boolean | undefined;
  /**
   * For a scroller whose own size, or that of its content, is animated: the
   * scrollbar follows the first change at once and the rest when they pause.
   * Following each one measures the whole scroller anew in every frame.
   */
  resizesInMotion?: boolean | undefined;
  /**
   * Styles the scrollport itself -- the box that clips. Padding on the host is
   * outside the clip, so a shadow, focus ring or outline drawn inside the
   * scroller is cut at the scrollport's edge; padding here keeps the overhang.
   */
  viewportClassName?: string | undefined;
}

let nativeScrollbarSize = 0;
let scrollbarProbe: HTMLDivElement | null = null;
let scrollbarMeasured = false;
const scrollbarSizeListeners = new Set<() => void>();

// The probe is parked off-page rather than hidden, because an unpainted box is
// a poor place to read a painted scrollbar's width from. It stays in the
// document so a ResizeObserver can watch it: the answer changes under a running
// page without necessarily resizing the window.
const ensureScrollbarProbe = () => {
  if (typeof document === 'undefined' || !document.body) return null;
  if (scrollbarProbe) {
    if (!scrollbarProbe.isConnected) {
      throw new Error('The native scrollbar probe left the document. Something is removing nodes from <body>; until it stops, every scroll area reads the platform as having overlay scrollbars.');
    }
    return scrollbarProbe;
  }
  const outer = document.createElement('div');
  outer.setAttribute('aria-hidden', 'true');
  outer.style.cssText = 'position:absolute;top:-9999px;width:500px;height:500px;overflow:auto;';
  const inner = document.createElement('div');
  inner.style.cssText = 'width:1000px;height:1000px;';
  outer.appendChild(inner);
  document.body.appendChild(outer);
  scrollbarProbe = outer;
  new ResizeObserver(updateNativeScrollbarSize).observe(outer);
  window.addEventListener('resize', updateNativeScrollbarSize);
  return outer;
};

function updateNativeScrollbarSize() {
  const probe = ensureScrollbarProbe();
  if (!probe) return;
  scrollbarMeasured = true;
  const next = Math.max(probe.offsetWidth - probe.clientWidth, probe.offsetHeight - probe.clientHeight);
  if (next === nativeScrollbarSize) return;
  nativeScrollbarSize = next;
  scrollbarSizeListeners.forEach(listener => listener());
}

const subscribeToScrollbarSize = (listener: () => void) => {
  scrollbarSizeListeners.add(listener);
  return () => scrollbarSizeListeners.delete(listener);
};

const getNativeScrollbarSize = () => {
  if (!scrollbarMeasured && globalThis.document?.body) {
    updateNativeScrollbarSize();
  }
  return nativeScrollbarSize;
};
const getServerScrollbarSize = () => 0;

const useOverlayScrollbarsEnabled = (): boolean => useSyncExternalStore(
  subscribeToScrollbarSize,
  getNativeScrollbarSize,
  getServerScrollbarSize,
) > 0;

// In the library's vocabulary there is no `auto`, and `scroll` means "this axis
// is mine", not "reserve a bar".
const libraryOverflowFor = (axes: ScrollAxes) => ({
  x: axes === 'vertical' ? 'hidden' as const : 'scroll' as const,
  y: axes === 'horizontal' ? 'hidden' as const : 'scroll' as const,
});

// Stable viewport style objects per axis/mode so consumers never receive fresh
// inline style objects on re-renders.
const VIEWPORT_STYLES: Record<ScrollAxes, Record<'native' | 'overlay', CSSProperties>> = {
  both: {
    native: { overflowX: 'auto', overflowY: 'auto' },
    overlay: { overflowX: 'scroll', overflowY: 'scroll' },
  },
  horizontal: {
    native: { overflowX: 'auto', overflowY: 'hidden' },
    overlay: { overflowX: 'scroll', overflowY: 'hidden' },
  },
  vertical: {
    native: { overflowX: 'hidden', overflowY: 'auto' },
    overlay: { overflowX: 'hidden', overflowY: 'scroll' },
  },
};

// Each is the timeout, the longest wait, and whether the first change is taken
// at once. Only changes of the tree and of sizes come with a motion; the other
// two are the library's defaults, which its types ask to repeat.
const MOTION_DEBOUNCE: { [source in 'mutation' | 'resize' | 'event' | 'env']: [number, number, boolean] | [number, number] } = {
  mutation: [100, 500, true],
  resize: [100, 500, true],
  event: [33, 99],
  env: [222, 666, true],
};

const initializeScrollArea = (
  host: HTMLElement,
  viewport: HTMLElement,
  axes: ScrollAxes,
  noTabIndex: boolean,
  overlayScrollbarsEnabled: boolean,
  resizesInMotion: boolean,
) => {
  if (!overlayScrollbarsEnabled) return;
  let disposed = false;
  let instance: { destroy: () => void } | null = null;
  void loadOverlayScrollbars().then(OverlayScrollbars => {
    if (disposed) return;
    instance = OverlayScrollbars({ target: host, elements: { viewport } }, {
      overflow: libraryOverflowFor(axes),
      ...(resizesInMotion ? { update: { debounce: MOTION_DEBOUNCE } } : {}),
      scrollbars: {
        autoHide: 'leave',
        autoHideSuspend: true,
        clickScroll: true,
      },
    }, {
      initialized(current) {
        if (noTabIndex) current.elements().viewport.removeAttribute('tabindex');
      },
    });
  });
  return () => {
    disposed = true;
    instance?.destroy();
  };
};

interface ScrollAreaHost {
  axes: ScrollAxes;
  noTabIndex?: boolean;
  resizesInMotion?: boolean;
  /**
   * A host whose scrollport is built by something else -- a virtualised list
   * owning its own element -- hands it over here instead of taking
   * `viewportRef`, so the wiring waits for the element the same way.
   */
  viewport?: HTMLElement | null;
}

/**
 * The whole recipe a scroll area host needs: the two elements, the props that
 * mark the host, the scrollport's own overflow, and the library binding
 * between them. `ScrollArea` is this hook over a plain div; a host that has to
 * be some other element calls the hook directly.
 */
export const useScrollAreaHost = ({ axes, noTabIndex = false, resizesInMotion = false, viewport }: ScrollAreaHost) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const overlayScrollbarsEnabled = useOverlayScrollbarsEnabled();

  useLayoutEffect(() => {
    const host = hostRef.current;
    const scrollport = viewport === undefined ? viewportRef.current : viewport;
    if (!host || !scrollport) return;
    return initializeScrollArea(host, scrollport, axes, noTabIndex, overlayScrollbarsEnabled, resizesInMotion);
  }, [axes, noTabIndex, overlayScrollbarsEnabled, resizesInMotion, viewport]);

  return {
    hostProps: {
      className: SCROLL_AREA_HOST_CLASS,
      ...(overlayScrollbarsEnabled ? { 'data-overlayscrollbars-initialize': '' } : {}),
      ref: hostRef,
    },
    viewportRef,
    viewportStyle: VIEWPORT_STYLES[axes][overlayScrollbarsEnabled ? 'overlay' : 'native'],
  };
};

export const ScrollArea = forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea({
  axes,
  children,
  className,
  contentClassName = '',
  noTabIndex = false,
  resizesInMotion = false,
  viewportClassName,
}, forwardedRef) {
  const { hostProps, viewportRef, viewportStyle } = useScrollAreaHost({ axes, noTabIndex, resizesInMotion });
  useImperativeHandle(forwardedRef, () => viewportRef.current as HTMLDivElement, [viewportRef]);

  return (
    <div {...hostProps} className={mergeClasses(hostProps.className, className)}>
      <div
        className={mergeClasses('h-full w-full', viewportClassName)}
        ref={viewportRef}
        style={viewportStyle}
      >
        <div className={contentClassName}>{children}</div>
      </div>
    </div>
  );
});
