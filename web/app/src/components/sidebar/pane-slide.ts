import { useEffect, useLayoutEffect, useRef } from 'react';

import { holdLayoutReaders, prefersReducedMotion } from '@floway-dev/web-lib';
import { SPLIT_VIEW_INLINE_EASING, SPLIT_VIEW_INLINE_MS } from '@floway-dev/web-winui';

interface ShownSnapshot {
  contentLeft: number;
  visibleWidth: number;
}

/**
 * Collapses and expands the sidebar the way WinUI's SplitView does it inline:
 * the content takes its final column in the first frame and a compositor
 * transform carries it there, while the pane keeps its open width and wipes
 * with a compositor clip-path (matching SplitView's PaneClipRectangleTransform)
 * at 200ms on cubic-bezier(0, 0.35, 0.15, 1) in both directions.
 * https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/SplitView/SplitView_themeresources.xaml#L10-L12
 * https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/SplitView/SplitView_themeresources.xaml#L355-L405
 *
 * The padded item lists (`[data-sidebar-list-clip]`) share the same right-edge
 * clip inset with 4px rounding so the selected item highlight and text labels
 * reach the 44px rail slot cleanly before the pane settles to its compact width,
 * avoiding any last-frame snap across the trailing 10px list padding.
 */
export const usePaneSlide = (collapsed: boolean) => {
  const paneRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shownRef = useRef<ShownSnapshot | null>(null);
  const slidesRef = useRef<Animation[]>([]);
  const runIdRef = useRef(0);

  useEffect(() => () => {
    runIdRef.current += 1;
    for (const slide of slidesRef.current) slide.cancel();
    slidesRef.current = [];
  }, []);

  useLayoutEffect(() => {
    const shown = shownRef.current;
    shownRef.current = null;
    const pane = paneRef.current;
    const content = contentRef.current;
    if (!shown || !pane || !content) return;

    const runId = ++runIdRef.current;
    for (const slide of slidesRef.current) slide.cancel();
    slidesRef.current = [];
    pane.style.width = '';
    pane.style.clipPath = '';
    if (prefersReducedMotion()) return;

    const targetWidth = pane.getBoundingClientRect().width;
    const contentLeft = content.getBoundingClientRect().left;
    if (collapsed) {
      pane.style.width = 'var(--floway-sidebar-width)';
    }
    const openWidth = pane.getBoundingClientRect().width;
    const fromRightClip = Math.max(0, openWidth - shown.visibleWidth);
    const toRightClip = Math.max(0, openWidth - targetWidth);
    const timing: KeyframeAnimationOptions = {
      duration: SPLIT_VIEW_INLINE_MS,
      easing: SPLIT_VIEW_INLINE_EASING,
    };
    const listClipTargets = Array.from(pane.querySelectorAll<HTMLElement>('[data-sidebar-list-clip]'));

    slidesRef.current = [
      pane.animate(
        [
          { clipPath: `inset(0 ${fromRightClip}px 0 0)` },
          { clipPath: `inset(0 ${toRightClip}px 0 0)` },
        ],
        timing,
      ),
      content.animate(
        [{ translate: `${shown.contentLeft - contentLeft}px` }, { translate: '0px' }],
        timing,
      ),
      ...listClipTargets.map(target => target.animate(
        [
          { clipPath: `inset(0 ${fromRightClip}px 0 0 round 4px)` },
          { clipPath: `inset(0 ${toRightClip}px 0 0 round 4px)` },
        ],
        timing,
      )),
    ];

    const settled = Promise.allSettled(slidesRef.current.map(slide => slide.finished));
    holdLayoutReaders(settled);
    void settled.then(() => {
      if (runIdRef.current !== runId) return;
      pane.style.width = '';
      pane.style.clipPath = '';
    });
  }, [collapsed]);

  return {
    contentRef,
    paneRef,
    /** Called before `collapsed` changes: a slide starts from what is on screen, be it halfway through another. */
    rememberShown: () => {
      const pane = paneRef.current;
      const content = contentRef.current;
      if (!pane || !content) return;
      const paneRect = pane.getBoundingClientRect();
      const contentRect = content.getBoundingClientRect();
      shownRef.current = {
        contentLeft: contentRect.left,
        visibleWidth: Math.max(0, contentRect.left - paneRect.left),
      };
    },
  };
};
