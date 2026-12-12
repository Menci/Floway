import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { BreadcrumbHeader, type BreadcrumbSegment } from './breadcrumb-header';

export interface PageHeaderHost {
  host: HTMLDivElement | null;
}

// Provided by an app shell so every route projects its title or breadcrumb bar
// into one stationary pinned header slot above the transitioning body frame,
// matching WinUI's NavigationView.Header behavior. Outside a shell (e.g.
// standalone component tests), the context is null and the header renders
// inline.
export const PageHeaderHostContext = createContext<PageHeaderHost | null>(null);
export const PageLeavingFrameContext = createContext(false);

export function PageHeader({
  actions,
  breadcrumbAriaLabel,
  className,
  segments,
  title,
}: {
  actions?: ReactNode | undefined;
  breadcrumbAriaLabel?: string | undefined;
  className?: string | undefined;
  segments?: readonly BreadcrumbSegment[] | undefined;
  title?: string | undefined;
}) {
  const headerHost = useContext(PageHeaderHostContext);
  const leaving = useContext(PageLeavingFrameContext);
  if (leaving) return null;

  const resolvedSegments: readonly BreadcrumbSegment[] = segments
    ?? (title !== undefined ? [{ label: title }] : []);
  if (resolvedSegments.length === 0) return null;

  const content = <BreadcrumbHeader
    actions={actions}
    ariaLabel={breadcrumbAriaLabel ?? resolvedSegments[0]!.label}
    className={className}
    segments={resolvedSegments}
  />;

  if (headerHost === null) return content;
  if (headerHost.host === null) return null;
  return createPortal(content, headerHost.host);
}
