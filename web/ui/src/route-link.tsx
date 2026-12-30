import type { MouseEvent, ReactNode } from 'react';
import { useHref, useLinkClickHandler, type NavigateOptions } from 'react-router';

import { pageNavigation } from '@floway-dev/web-lib';
import { Link } from '@floway-dev/web-winui';

export interface RouteAddress {
  href: string;
  onClick: (event: MouseEvent<HTMLElement>) => void;
}

export const isPlainPrimaryClick = (event: MouseEvent<HTMLElement>): boolean =>
  !event.defaultPrevented
  && event.button === 0
  && !event.metaKey
  && !event.altKey
  && !event.ctrlKey
  && !event.shiftKey;

// The address a control carries so that every click the browser handles itself
// -- middle, modified, and "open in new tab" from the context menu -- lands on
// a real anchor and opens a second tab. Only the plain left click is taken
// here, which is what keeps a control's behaviour the one it already had.
//
// `onActivate` is for a surface that owns its own transition, holding the view
// in state and writing the URL after it; the address then only has to say where
// that view lives. Without it the plain click is the router's, and a page change
// carries the mark ../../lib/page-navigation.ts describes.
export function useRouteAddress(
  to: string,
  onActivate?: () => void,
  navigationOptions: NavigateOptions = pageNavigation,
): RouteAddress {
  const href = useHref(to);
  const routerClick = useLinkClickHandler<HTMLElement>(to, navigationOptions);
  return {
    href,
    onClick: event => {
      if (onActivate === undefined) {
        routerClick(event);
        return;
      }
      if (!isPlainPrimaryClick(event)) return;
      event.preventDefault();
      onActivate();
    },
  };
}

// The same plain-click split as `useRouteAddress`, for a full-document
// navigation whose click handler also transitions the control into a disabled
// or busy state. Fluent's `useARIAButtonProps` removes `href` when `disabled`
// or `disabledFocusable` turns true, and React flushes a discrete click's state
// update before the browser runs the anchor's default activation, so relying on
// the anchor's native click navigation would silently drop the redirect.
// https://github.com/microsoft/fluentui/blob/6dee27b023a2d989f032b4adacb2135d336a67fb/packages/react-components/react-aria/library/src/button/useARIAButtonProps.ts#L147-L149
export function documentAddress(
  href: string,
  onNavigate?: () => void,
): RouteAddress {
  return {
    href,
    onClick: event => {
      if (!isPlainPrimaryClick(event)) return;
      event.preventDefault();
      window.location.assign(href);
      onNavigate?.();
    },
  };
}

// A link to another dashboard route, spelled as the Fluent Link the WinUI layer
// paints rather than as a router Link the layer cannot reach.
//
// `children` is optional because `Trans` supplies them by cloning the element
// it was handed, so an interpolated link is authored without any.
export function RouteLink({ children, to }: { children?: ReactNode | undefined; to: string }) {
  const address = useRouteAddress(to);
  return <Link {...address}>{children}</Link>;
}
