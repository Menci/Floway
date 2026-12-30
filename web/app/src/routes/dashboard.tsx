import { NavigationRegular } from '@fluentui/react-icons';
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Navigate,
  redirect,
  useLocation,
  useMatches,
  useNavigationType,
  useOutlet,
} from 'react-router';

import type { AuthUser } from '../api/auth';
import { signInPathForLocation, signInPathForRequest } from '../auth/return-to';
import { FlowayLogo } from '../components/logo';
import { pageFrameTransitionClass, usePageFrames } from '../components/page-frames';
import { Sidebar } from '../components/sidebar/nav';
import { usePaneSlide } from '../components/sidebar/pane-slide';
import { useTranslation } from '../i18n/translation';
import '../plugins/panel-driver';
import '../upstreams';
import { useAuthStore } from '../stores/auth-store';
import type { Route } from './+types/dashboard';
import type { DashboardOutletContext } from './dashboard-context';
import { isDashboardWorkspaceHandle, readDashboardSubpageRoot } from './dashboard-route-handle';
import { requireDashboardSession } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import { readRestoredScrollTop, saveScrollPosition } from './scroll-restoration';
import { prefersReducedMotion, type PageTransitionKind } from '@floway-dev/web-lib';
import {
  OutcomeToastProvider,
  PageHeaderHostContext,
  PageLeavingFrameContext,
  SCROLLPORT_FILL_CLASS,
  type PageHeaderHost,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Button,
  DrawerBody,
  OverlayDrawer,
  PAGE_ENTER_EASING,
  PAGE_ENTER_MS,
  PAGE_ENTER_OFFSET_PX,
} from '@floway-dev/web-winui';

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'floway.sidebar.collapsed';

const readStoredSidebarCollapsed = (): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

const writeStoredSidebarCollapsed = (collapsed: boolean): void => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? 'true' : 'false');
  } catch {
    // Without storage the choice lasts as long as the page.
  }
};

const subpageDepth = (pathname: string, rootPath: string): number => {
  const normalizedRoot = rootPath.replace(/\/+$/, '');
  const normalizedPath = pathname.replace(/\/+$/, '');
  if (normalizedPath === normalizedRoot || !normalizedPath.startsWith(`${normalizedRoot}/`)) return 0;
  return normalizedPath.slice(normalizedRoot.length + 1).split('/').filter(Boolean).length;
};

export const resolveDashboardTransition = ({
  fromPathname,
  fromSubpageRoot,
  toPathname,
  toSubpageRoot,
}: {
  fromPathname: string;
  fromSubpageRoot: string | null;
  toPathname: string;
  toSubpageRoot: string | null;
}): PageTransitionKind => {
  if (fromSubpageRoot !== null && fromSubpageRoot === toSubpageRoot) {
    const fromDepth = subpageDepth(fromPathname, toSubpageRoot);
    const toDepth = subpageDepth(toPathname, toSubpageRoot);
    if (toDepth > fromDepth) return 'slide-forward';
    if (toDepth < fromDepth) return 'slide-back';
  }
  return 'entrance';
};

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  requireDashboardSession(request);
  const user = await useAuthStore.getState().refresh();
  if (user) {
    return null;
  }
  const error = useAuthStore.getState().error;
  if (error) throw new Error(error.message, { cause: error });
  throw redirect(signInPathForRequest(request));
}

export const shouldRevalidate = revalidateOnPathnameChange;

// The signed-in check is its own component so everything below takes a user
// rather than a user-or-null: a hook cannot run behind a condition.
export default function Dashboard({}: Route.ComponentProps) {
  const user = useAuthStore(state => state.session?.user ?? null);
  const signedOut = useAuthStore(state => state.signedOut);
  const location = useLocation();
  if (!user) return <Navigate replace to={signedOut ? '/' : signInPathForLocation(location)} />;
  return <DashboardShell user={user} />;
}

function DashboardShell({ user }: { user: AuthUser }) {
  const { t } = useTranslation();
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [headerHost, setHeaderHost] = useState<HTMLDivElement | null>(null);
  const paneSlide = usePaneSlide(sidebarCollapsed);
  const toggleSidebarCollapsed = () => {
    paneSlide.rememberShown();
    setSidebarCollapsed(!sidebarCollapsed);
    writeStoredSidebarCollapsed(!sidebarCollapsed);
  };
  const headerHostContext = useMemo<PageHeaderHost>(() => ({ host: headerHost }), [headerHost]);
  // The entrance is started on the element, not declared in the sheet;
  // ../winui/page-transition.css.ts says why. React state and a deliberate
  // one-turn wait both put frames between the page appearing and it moving.
  const firstFrameRef = useRef<HTMLDivElement>(null);
  const leavingFrameRef = useRef<HTMLDivElement>(null);
  const lastHeaderHeightRef = useRef<number | null>(null);
  const entranceStarted = useRef(false);
  useLayoutEffect(() => {
    // StrictMode double-invokes layout effects in development; a second
    // animation would start from an offset the first has already left.
    if (entranceStarted.current) return;
    if (prefersReducedMotion()) return;
    const frame = firstFrameRef.current;
    if (!frame) return;
    entranceStarted.current = true;
    // A pending animation applies no fill, so the class holds the frame at its
    // first key frame -- in this same synchronous block, so nothing paints
    // between. Declared in the markup it would park the page low for anyone
    // whose browser never ran this effect or who asked for less motion.
    frame.classList.add('floway-page-entrance');
    frame.animate(
      [{ translate: `0 ${PAGE_ENTER_OFFSET_PX}px` }, { translate: 'none' }],
      { duration: PAGE_ENTER_MS, easing: PAGE_ENTER_EASING, fill: 'forwards' },
    );
  }, []);
  const matches = useMatches();
  const workspace = matches.some(match => isDashboardWorkspaceHandle(match.handle));
  const subpageRoot = matches
    .map(match => readDashboardSubpageRoot(match.handle))
    .find(root => root !== null) ?? null;

  // `useOutlet` keys its element on the context object, so a new context every
  // render remounts the held page.
  const outletContext = useMemo(() => ({ user } satisfies DashboardOutletContext), [user]);
  const outlet = useOutlet(outletContext);
  // The scroller belongs to the page, not the shell, so a held page keeps its
  // own scroll position while it leaves.
  const page = <DashboardPageScroller workspace={workspace}>{outlet}</DashboardPageScroller>;
  const frames = usePageFrames(page, { resolveTransition: resolveDashboardTransition, subpageRoot });
  const leavingFrame = frames.find(frame => frame.leaving);
  const currentFrame = frames.find(frame => !frame.leaving)!;

  useLayoutEffect(() => {
    if (!headerHost) return;
    lastHeaderHeightRef.current = headerHost.getBoundingClientRect().height;
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      lastHeaderHeightRef.current = headerHost.getBoundingClientRect().height;
    });
    observer.observe(headerHost);
    return () => observer.disconnect();
  }, [headerHost]);

  // WinUI's NavigationView snaps HeaderContent between HeaderVisible and
  // HeaderCollapsed without a transition
  // (https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.cpp#L4565-L4570),
  // which jumps the outgoing content frame whenever a route changes header
  // height (e.g. narrow viewports stacking actions on one page and not the
  // next, or a route without PageHeader). Compensate on the leaving frame's
  // margin-top before paint so it exits from its pre-navigation y-coordinate
  // and height while keeping `translate` free for the leave animation.
  useLayoutEffect(() => {
    if (!headerHost) return;
    const nextHeight = headerHost.getBoundingClientRect().height;
    const previousHeight = lastHeaderHeightRef.current;
    lastHeaderHeightRef.current = nextHeight;
    const leavingEl = leavingFrameRef.current;
    if (!leavingEl || previousHeight === null) return;
    const delta = previousHeight - nextHeight;
    leavingEl.style.marginTop = Math.abs(delta) < 0.01 ? '' : `${delta}px`;
  }, [currentFrame.id, leavingFrame?.id, headerHost]);

  return (
    <OutcomeToastProvider>
      <PageHeaderHostContext.Provider value={headerHostContext}>
        <a
          className="fixed left-3 top-3 z-[100000] [transform:translateY(-5rem)] rounded-md bg-fui-bg1 px-3 py-2 text-fui-fg1 [box-shadow:0_10px_15px_-3px_rgba(0,0,0,0.1),0_4px_6px_-4px_rgba(0,0,0,0.1)] focus:[transform:translateY(0)]"
          href="#dashboard-main"
        >
          {t('app.navigation.skip')}
        </a>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] h-[100dvh] min-h-0 overflow-hidden max-[900px]:grid-cols-1 max-[900px]:grid-rows-[48px_minmax(0,1fr)]">
          {/* Open pane caps at 300px matching Windows 11 Settings' OpenPaneLength.
              Collapsed rail is 72px: the 40px icon slot (8px leading + 24px icon
              + 8px trailing) inside 16px list padding on each side, keeping icons
              anchored horizontally across collapse and expand. */}
          <div className={`relative min-h-0 max-[900px]:hidden [--floway-sidebar-width:clamp(260px,20vw,300px)] ${sidebarCollapsed ? 'w-[72px]' : 'w-[var(--floway-sidebar-width)]'}`}>
            <div className="absolute inset-y-0 start-0 w-full overflow-hidden [contain:strict]" ref={paneSlide.paneRef}>
              <Sidebar collapsed={sidebarCollapsed} onToggleCollapse={toggleSidebarCollapsed} user={user} />
            </div>
          </div>
          {/* Windows 11 Settings narrow top bar: 48px minimum height with no
              bottom divider stroke in light or dark themes. */}
          <header className="hidden max-[900px]:flex items-center gap-3 px-4">
            <Button
              appearance="subtle"
              aria-label={t('app.navigation.open')}
              icon={<NavigationRegular />}
              onClick={() => setNavigationOpen(true)}
            />
            <FlowayLogo compact />
          </header>
          <div className="flex flex-col min-h-0 overflow-hidden" data-dashboard-content="" ref={paneSlide.contentRef}>
            <div
              className="flex-none p-[24px_var(--floway-page-inset)_20px_var(--floway-page-inset-start)] max-[680px]:p-[16px_16px_12px] empty:hidden"
              data-dashboard-header=""
              ref={setHeaderHost}
            />
            <div className="grid grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] flex-1 min-h-0 overflow-hidden">
              {frames.map(frame => <div
                aria-hidden={frame.leaving || undefined}
                className={`col-start-1 row-start-1 min-h-0 ${pageFrameTransitionClass(frame)}`}
                id={frame.leaving ? undefined : 'dashboard-main'}
                role={frame.leaving ? undefined : 'main'}
                inert={frame.leaving}
                key={frame.id}
                onAnimationEnd={frame.onAnimationEnd}
                ref={frame.leaving ? leavingFrameRef : frame.id === 0 ? firstFrameRef : undefined}
                tabIndex={frame.leaving ? undefined : -1}
              >
                <PageLeavingFrameContext.Provider value={frame.leaving}>
                  {frame.node}
                </PageLeavingFrameContext.Provider>
              </div>)}
            </div>
          </div>
        </div>
        <OverlayDrawer
          aria-label={t('app.navigation.label')}
          backdrop={{ className: 'floway-drawer-light-dismiss' }}
          onOpenChange={(_, data) => setNavigationOpen(data.open)}
          open={navigationOpen}
          position="start"
        >
          <DrawerBody className="!p-0">
            <Sidebar onNavigate={() => setNavigationOpen(false)} user={user} />
          </DrawerBody>
        </OverlayDrawer>
      </PageHeaderHostContext.Provider>
    </OutcomeToastProvider>
  );
}

function DashboardPageScroller({ children, workspace }: { children: ReactNode; workspace: boolean }) {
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
    contentClassName={workspace ? 'h-full' : 'min-h-full'}
    noTabIndex
    ref={viewportRef}
  >
    <div className={`${workspace ? SCROLLPORT_FILL_CLASS : ''} p-[3px_var(--floway-page-inset)_36px_var(--floway-page-inset-start)] max-[680px]:p-[3px_16px_24px]`} data-dashboard-scroll-inner="">{children}</div>
  </ScrollArea>;
}
