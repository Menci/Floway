import { useContext, useState } from 'react';
import type { AnimationEventHandler, ReactNode } from 'react';
import {
  NavigationType,
  useLocation,
  useNavigationType,
  UNSAFE_DataRouterContext,
  UNSAFE_DataRouterDataContext,
  UNSAFE_DataRouterNavigationContext,
  UNSAFE_DataRouterStateContext,
  UNSAFE_FetchersContext,
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
  UNSAFE_ViewTransitionContext,
} from 'react-router';

import { isPageChange, readPageTransition, type PageTransitionKind } from '@floway-dev/web-lib';
import { PAGE_LEAVE_ANIMATIONS } from '@floway-dev/web-winui';

// The outgoing page, kept on screen while it leaves. The browser's View
// Transition API would snapshot it for us; this exists so the transition does
// not depend on its availability.
//
// `<Routes location>` cannot render the old location under framework mode:
// `RouterProvider` passes `locationArg` as `undefined` and matching ignores it
// once a data router is present, so the tree renders with no loader data, and
// `withComponentProps` calls `useLoaderData()` unconditionally. So the old page
// is held as the element the router already handed out. That element carries
// its route context as a prop, but React Router 8 reads route data
// (`loaderData`, `actionData`, `errors`), navigation state, and fetchers from
// split live contexts (`UNSAFE_DataRouterDataContext`,
// `UNSAFE_DataRouterNavigationContext`, `UNSAFE_FetchersContext`, etc.), which
// `mergeLoaderData` has already narrowed to the new match set -- hence
// freezing every per-navigation router context.
//
// The contexts must be captured while the page is still current. This component
// mounts during the render that navigated AWAY, so `useState(useContext(X))`
// here -- the shape every published version of this trick uses -- freezes the
// page that just replaced it, and the held page comes up with no data at all.
// They are read in `usePageFrames` on every render and handed in.

type RouterContexts = ReturnType<typeof useRouterContexts>;

const useRouterContexts = () => ({
  dataRouter: useContext(UNSAFE_DataRouterContext),
  dataRouterState: useContext(UNSAFE_DataRouterStateContext),
  dataRouterData: useContext(UNSAFE_DataRouterDataContext),
  dataRouterNavigation: useContext(UNSAFE_DataRouterNavigationContext),
  fetchers: useContext(UNSAFE_FetchersContext),
  viewTransition: useContext(UNSAFE_ViewTransitionContext),
  location: useContext(UNSAFE_LocationContext),
  navigation: useContext(UNSAFE_NavigationContext),
  route: useContext(UNSAFE_RouteContext),
});

const sameRouterContexts = (a: RouterContexts, b: RouterContexts): boolean =>
  a.dataRouter === b.dataRouter
  && a.dataRouterState === b.dataRouterState
  && a.dataRouterData === b.dataRouterData
  && a.dataRouterNavigation === b.dataRouterNavigation
  && a.fetchers === b.fetchers
  && a.viewTransition === b.viewTransition
  && a.location === b.location
  && a.navigation === b.navigation
  && a.route === b.route;

// `RouterProvider` stores `fetcherData` in a mutable ref `Map` and deletes
// unmounted fetchers in place on navigation, so copy it once when freezing.
const snapshotLeavingContexts = (contexts: RouterContexts): RouterContexts =>
  contexts.fetchers
    ? {
        ...contexts,
        fetchers: {
          ...contexts.fetchers,
          fetcherData: new Map(contexts.fetchers.fetcherData),
        },
      }
    : contexts;

// The current page is wrapped too, with the values already in scope: React
// reconciles by type at a position, so a page rendered bare while current and
// wrapped once it leaves would unmount and remount on the way out, losing the
// state the frame is held on screen to show.
function FrozenRoute({ contexts, children }: { contexts: RouterContexts; children: ReactNode }) {
  return <UNSAFE_DataRouterContext.Provider value={contexts.dataRouter}>
    <UNSAFE_DataRouterStateContext.Provider value={contexts.dataRouterState}>
      <UNSAFE_DataRouterDataContext.Provider value={contexts.dataRouterData}>
        <UNSAFE_DataRouterNavigationContext.Provider value={contexts.dataRouterNavigation}>
          <UNSAFE_FetchersContext.Provider value={contexts.fetchers}>
            <UNSAFE_ViewTransitionContext.Provider value={contexts.viewTransition}>
              <UNSAFE_LocationContext.Provider value={contexts.location}>
                <UNSAFE_NavigationContext.Provider value={contexts.navigation}>
                  <UNSAFE_RouteContext.Provider value={contexts.route}>
                    {children}
                  </UNSAFE_RouteContext.Provider>
                </UNSAFE_NavigationContext.Provider>
              </UNSAFE_LocationContext.Provider>
            </UNSAFE_ViewTransitionContext.Provider>
          </UNSAFE_FetchersContext.Provider>
        </UNSAFE_DataRouterNavigationContext.Provider>
      </UNSAFE_DataRouterDataContext.Provider>
    </UNSAFE_DataRouterStateContext.Provider>
  </UNSAFE_DataRouterContext.Provider>;
}

const FRAME_CLASSES: Record<PageTransitionKind, { enter: string; leave: string }> = {
  entrance: { enter: 'floway-page-entering', leave: 'floway-page-leaving' },
  'slide-forward': { enter: 'floway-page-slide-forward-entering', leave: 'floway-page-slide-forward-leaving' },
  'slide-back': { enter: 'floway-page-slide-back-entering', leave: 'floway-page-slide-back-leaving' },
};

export const pageFrameTransitionClass = (frame: Pick<PageFrame, 'id' | 'leaving' | 'transition'>): string => {
  if (frame.leaving) return FRAME_CLASSES[frame.transition].leave;
  if (frame.id > 0) return FRAME_CLASSES[frame.transition].enter;
  return '';
};

export interface PageFrame {
  /** Stable across a URL rewrite, new on a page change. */
  id: number;
  node: ReactNode;
  leaving: boolean;
  transition: PageTransitionKind;
  /**
   * Belongs on the element that carries the transition classes: the leaving
   * frame is dropped when its own leave animation ends, so its lifetime is the
   * animation's rather than a second statement of the animation's length.
   */
  onAnimationEnd: AnimationEventHandler<HTMLElement>;
}

export interface PageFramesOptions {
  /**
   * Optional hierarchical section root (e.g. `/dashboard/services/api-keys`).
   * Passed as `fromSubpageRoot` / `toSubpageRoot` into `resolveTransition` so
   * parent-child navigations inside one hierarchy can pick a horizontal Slide
   * while cross-section navigations stay on Entrance.
   */
  subpageRoot?: string | null | undefined;
  /**
   * Optional classifier that picks the WinUI transition kind between two
   * locations inside the frame host.
   */
  resolveTransition?: ((info: {
    fromPathname: string;
    toPathname: string;
    fromSubpageRoot: string | null;
    toSubpageRoot: string | null;
    navigationType: NavigationType;
    state: unknown;
  }) => PageTransitionKind) | undefined;
}

/**
 * The frames to draw: the current page, and the page it replaced for as long as
 * that one takes to leave.
 *
 * The id moves only on a page change, never on a URL rewrite. Every navigation
 * gets a new `location.key`, including the `replace` a filter does, so keying
 * frames on that would remount the scroller and everything in it whenever a
 * chart changed its range.
 *
 * The leaving frame keeps the id it already had, so React matches it to the DOM
 * already on screen. Held under a new id it would mount afresh: the outgoing
 * page would snap back to its initial state, lose its scroll position and re-run
 * its effects, and only then fade.
 */
export const usePageFrames = (outlet: ReactNode, options?: PageFramesOptions): PageFrame[] => {
  const location = useLocation();
  const navigationType = useNavigationType();
  const contexts = useRouterContexts();
  const subpageRoot = options?.subpageRoot ?? null;
  const [current, setCurrent] = useState<{
    id: number;
    key: string;
    pathname: string;
    subpageRoot: string | null;
    node: ReactNode;
    contexts: RouterContexts;
    transition: PageTransitionKind;
  }>({
    id: 0,
    key: location.key,
    pathname: location.pathname,
    subpageRoot,
    node: outlet,
    contexts,
    transition: 'entrance',
  });
  const [leaving, setLeaving] = useState<{
    id: number;
    node: ReactNode;
    contexts: RouterContexts;
    transition: PageTransitionKind;
  } | null>(null);

  if (current.key !== location.key) {
    // Derived from the location during render rather than in an effect: an
    // effect lands a frame later, and that frame would already show the new
    // page where the old one is supposed to still be.
    //
    // A rewrite carries the entry's state forward (../lib/page-navigation.ts),
    // so the mark alone no longer separates arriving at a page from restating
    // its URL; what separates them is that a rewrite replaces the entry it is
    // already on, while entering and going back push and pop.
    const samePathname = current.pathname === location.pathname;
    const sameSubpageTree = subpageRoot !== null && current.subpageRoot === subpageRoot;
    const pageChange = navigationType !== NavigationType.Replace
      && (isPageChange(location.state) || (sameSubpageTree && !samePathname));
    const transition: PageTransitionKind = pageChange
      ? (options?.resolveTransition?.({
          fromPathname: current.pathname,
          toPathname: location.pathname,
          fromSubpageRoot: current.subpageRoot,
          toSubpageRoot: subpageRoot,
          navigationType,
          state: location.state,
        }) ?? readPageTransition(location.state) ?? 'entrance')
      : current.transition;

    setLeaving(pageChange
      ? { id: current.id, node: current.node, contexts: snapshotLeavingContexts(current.contexts), transition }
      : null);
    setCurrent({
      id: pageChange ? current.id + 1 : current.id,
      key: location.key,
      pathname: location.pathname,
      subpageRoot,
      node: outlet,
      contexts,
      transition,
    });
  } else if (!sameRouterContexts(current.contexts, contexts)) {
    setCurrent({
      ...current,
      node: outlet,
      contexts,
    });
  }

  // The frame is dropped by the animation that fades it, not by a timer of the
  // same length: a clamped animation -- what a request for reduced motion turns
  // the fade into -- would otherwise leave a fully mounted, invisible copy of
  // the page running its effects and its polling for the rest of the timer. The
  // page inside the frame animates too, so only this element's own leave
  // animation counts.
  const onAnimationEnd: AnimationEventHandler<HTMLElement> = event => {
    if (event.target !== event.currentTarget || !PAGE_LEAVE_ANIMATIONS.has(event.animationName)) return;
    setLeaving(null);
  };

  const frames: PageFrame[] = [{
    id: current.id,
    node: <FrozenRoute contexts={contexts}>{outlet}</FrozenRoute>,
    leaving: false,
    transition: current.transition,
    onAnimationEnd,
  }];
  if (leaving) {
    frames.unshift({
      id: leaving.id,
      node: <FrozenRoute contexts={leaving.contexts}>{leaving.node}</FrozenRoute>,
      leaving: true,
      transition: leaving.transition,
      onAnimationEnd,
    });
  }
  return frames;
};
