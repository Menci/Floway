import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigationType } from 'react-router';

import { BreadcrumbHeader, type BreadcrumbSegment } from './breadcrumb-header';
import { ScrollArea } from './scroll-area';
import type { PageTransitionKind } from '../../lib/page-navigation';
import { readRestoredScrollTop, saveScrollPosition } from '../../lib/scroll-restoration';
import { pageFrameTransitionClass, usePageFrames } from '../page-frames';

export type SubpageTransitionStyle = 'drill' | 'slide' | 'entrance';
export type SubpageHeaderMode = 'pinned' | 'scrolling';

const pathDepth = (pathname: string, rootPath: string): number => {
  const normalizedRoot = rootPath.replace(/\/+$/, '');
  const normalizedPath = pathname.replace(/\/+$/, '');
  if (normalizedPath === normalizedRoot || !normalizedPath.startsWith(`${normalizedRoot}/`)) return 0;
  return normalizedPath.slice(normalizedRoot.length + 1).split('/').filter(Boolean).length;
};

const transitionForDirection = (
  style: SubpageTransitionStyle,
  direction: 'forward' | 'back',
): PageTransitionKind => {
  if (style === 'entrance') return 'entrance';
  if (style === 'slide') return direction === 'forward' ? 'slide-forward' : 'slide-back';
  return direction === 'forward' ? 'drill-in' : 'drill-out';
};

// Reusable WinUI 3 sub-page host modeled after Windows 11 Settings and
// PowerToys Command Palette: a stationary Title-sized BreadcrumbBar sits above
// a frame grid whose child pages run DrillInNavigationTransitionInfo (or a
// caller-selected transition) while each frame owns its own vertical scroller
// so an outgoing frame preserves its scroll offset as it leaves.
// https://github.com/microsoft/PowerToys/blob/166f1ea31c01e825ffdf6fc790072bd3e0107937/src/modules/cmdpal/Microsoft.CmdPal.UI/Settings/SettingsWindow.xaml#L221-L265
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/phone/lib/ThemeTransitions.cpp#L2829-L3031
export function SubpageShell({
  breadcrumbAriaLabel,
  contentMaxWidthClass = 'max-w-[960px]',
  description,
  headerMode = 'pinned',
  outlet,
  rootPath,
  segments,
  transitionStyle = 'drill',
}: {
  breadcrumbAriaLabel: string;
  contentMaxWidthClass?: string | undefined;
  description?: string | undefined;
  headerMode?: SubpageHeaderMode | undefined;
  outlet: ReactNode;
  rootPath: string;
  segments: readonly BreadcrumbSegment[];
  transitionStyle?: SubpageTransitionStyle | undefined;
}) {
  const resolveTransition = useCallback(({ fromPathname, toPathname }: {
    fromPathname: string;
    toPathname: string;
  }): PageTransitionKind => {
    const fromDepth = pathDepth(fromPathname, rootPath);
    const toDepth = pathDepth(toPathname, rootPath);
    return transitionForDirection(transitionStyle, toDepth >= fromDepth ? 'forward' : 'back');
  }, [rootPath, transitionStyle]);

  const header = <BreadcrumbHeader
    ariaLabel={breadcrumbAriaLabel}
    description={description}
    segments={segments}
  />;

  const page = <SubpageFrameScroller
    contentMaxWidthClass={contentMaxWidthClass}
    header={headerMode === 'scrolling' ? header : undefined}
  >
    {outlet}
  </SubpageFrameScroller>;

  const frames = usePageFrames(page, { resolveTransition });

  return <div className="flex flex-col h-full min-h-0">
    {headerMode === 'pinned' && (
      <div className="flex-none p-[19px_var(--floway-page-inset)_15px] max-[680px]:p-[13px_16px_13px]">
        <div className={contentMaxWidthClass}>{header}</div>
      </div>
    )}
    <div className="grid grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] flex-1 min-h-0 overflow-hidden">
      {frames.map(frame => (
        <div
          aria-hidden={frame.leaving || undefined}
          className={`col-start-1 row-start-1 min-h-0 ${pageFrameTransitionClass(frame)}`}
          inert={frame.leaving}
          key={frame.id}
          onAnimationEnd={frame.onAnimationEnd}
        >
          {frame.node}
        </div>
      ))}
    </div>
  </div>;
}

function SubpageFrameScroller({
  children,
  contentMaxWidthClass,
  header,
}: {
  children: ReactNode;
  contentMaxWidthClass: string;
  header?: ReactNode | undefined;
}) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const viewportRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const target = readRestoredScrollTop(navigationType, location);
    const restoreTarget = target !== null && target > 0 ? target : null;
    let restoring = restoreTarget !== null;
    if (restoreTarget !== null) {
      viewport.scrollTop = restoreTarget;
    }
    const onScroll = () => {
      if (restoring) return;
      saveScrollPosition(location.key, location.pathname, viewport.scrollTop);
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    let rafId: number | null = null;
    if (restoreTarget !== null) {
      rafId = window.requestAnimationFrame(() => {
        viewport.scrollTop = restoreTarget;
        restoring = false;
      });
    }
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      viewport.removeEventListener('scroll', onScroll);
      saveScrollPosition(location.key, location.pathname, restoring && restoreTarget !== null ? restoreTarget : viewport.scrollTop, true);
    };
  }, [location, navigationType]);

  return <ScrollArea
    axes="vertical"
    className="h-full min-h-0"
    contentClassName="min-h-full"
    noTabIndex
    ref={viewportRef}
  >
    <div className={header === undefined
      ? 'p-[3px_var(--floway-page-inset)_var(--floway-page-inset)] max-[680px]:p-[3px_16px_16px]'
      : 'p-[19px_var(--floway-page-inset)_var(--floway-page-inset)] max-[680px]:p-[13px_16px_16px]'}
    >
      <div className={`${contentMaxWidthClass} min-w-0`}>
        {header !== undefined && <div className="mb-[15px]">{header}</div>}
        {children}
      </div>
    </div>
  </ScrollArea>;
}
