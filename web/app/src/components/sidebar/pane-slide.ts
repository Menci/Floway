import { useLayoutEffect, useRef } from 'react';

import { holdLayoutReaders, prefersReducedMotion } from '@floway-dev/web-lib';
import { COLLAPSE_ANIMATION_MS, CONTROL_FAST_OUT_SLOW_IN_EASING, EXPAND_ANIMATION_MS } from '@floway-dev/web-winui';

/**
 * Collapses and expands the sidebar the way WinUI's SplitView does it inline:
 * the content takes its final column in the first frame and a transform carries
 * it there. Animating the column itself lays the whole page out again in every
 * frame, and draws every chart on it again.
 * https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/SplitView/SplitView_themeresources.xaml#L355-L405
 *
 * The pane does animate its width, which cuts its labels off at the edge of the
 * content. It is out of the page's flow, so only its own rows follow.
 *
 * SplitView runs both ways in 200ms. This runs on the timing of Expander, since
 * the section headers fold like one while the pane moves and the two have to
 * end together.
 * https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/SplitView/SplitView_themeresources.xaml#L10-L12
 */
export const usePaneSlide = (collapsed: boolean) => {
  const paneRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shownRef = useRef<{ contentLeft: number; paneWidth: number } | null>(null);
  const slidesRef = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const shown = shownRef.current;
    shownRef.current = null;
    const pane = paneRef.current;
    const content = contentRef.current;
    if (!shown || !pane || !content) return;
    for (const slide of slidesRef.current) slide.cancel();
    slidesRef.current = [];
    if (prefersReducedMotion()) return;
    const paneWidth = pane.getBoundingClientRect().width;
    const contentLeft = content.getBoundingClientRect().left;
    const timing = { duration: collapsed ? COLLAPSE_ANIMATION_MS : EXPAND_ANIMATION_MS, easing: CONTROL_FAST_OUT_SLOW_IN_EASING };
    slidesRef.current = [
      pane.animate([{ width: `${shown.paneWidth}px` }, { width: `${paneWidth}px` }], timing),
      content.animate([{ translate: `${shown.contentLeft - contentLeft}px` }, { translate: '0px' }], timing),
    ];
    holdLayoutReaders(Promise.allSettled(slidesRef.current.map(slide => slide.finished)));
  }, [collapsed]);

  return {
    contentRef,
    paneRef,
    /** Called before `collapsed` changes: a slide starts from what is on screen, be it halfway through another. */
    rememberShown: () => {
      const pane = paneRef.current;
      const content = contentRef.current;
      if (pane && content) shownRef.current = { contentLeft: content.getBoundingClientRect().left, paneWidth: pane.getBoundingClientRect().width };
    },
  };
};
