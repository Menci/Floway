import type { ReactNode } from 'react';

import { useRouteAddress } from './route-link';
import { TruncationTooltip } from './truncation-tooltip';
import { slideBackNavigation } from '@floway-dev/web-lib';
import { fluentComponents } from '@floway-dev/web-winui';

const { mergeClasses } = fluentComponents;

export interface BreadcrumbSegment {
  label: string;
  /** Route destination for ancestor segments. Omit on the current (last) segment. */
  to?: string | undefined;
  /** Optional custom content replacing the static current-segment label (e.g. a switcher trigger). */
  renderCurrent?: (() => ReactNode) | undefined;
}

// WinUI 3 ChevronRightMed (\uE974) at 16px, matching BreadcrumbBarChevronLeftToRight
// and BreadcrumbBarChevronFontSize in Windows 11 Settings headers.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Breadcrumb/BreadcrumbBar_themeresources.xaml#L5
// https://github.com/microsoft/PowerToys/blob/166f1ea31c01e825ffdf6fc790072bd3e0107937/src/modules/cmdpal/Microsoft.CmdPal.UI/Settings/SettingsWindow.xaml#L241-L243
function BreadcrumbChevron() {
  return <span aria-hidden className="floway-breadcrumb-chevron">
    <svg fill="currentColor" height="16" viewBox="0 0 16 16" width="16">
      <path d="M5.65 3.15a.5.5 0 0 1 .7 0l4.5 4.5a.5.5 0 0 1 0 .7l-4.5 4.5a.5.5 0 0 1-.7-.7L9.79 8 5.65 3.85a.5.5 0 0 1 0-.7Z" />
    </svg>
  </span>;
}

function AncestorSegment({ label, to }: { label: string; to: string }) {
  const address = useRouteAddress(to, undefined, slideBackNavigation);
  return <a {...address} className="floway-breadcrumb-link">{label}</a>;
}

export function BreadcrumbHeader({
  actions,
  ariaLabel,
  className,
  segments,
}: {
  actions?: ReactNode | undefined;
  ariaLabel: string;
  className?: string | undefined;
  segments: readonly BreadcrumbSegment[];
}) {
  if (segments.length === 0) return null;
  return <header className={mergeClasses('flex items-center justify-between gap-[18px] min-w-0 max-[900px]:flex-col max-[900px]:items-stretch', className)}>
    <div className="min-w-0 flex-1">
      {segments.length === 1
        ? <h1 className="floway-breadcrumb-current">{segments[0]!.label}</h1>
        : <nav aria-label={ariaLabel} className="min-w-0">
            <ol className="floway-breadcrumb-list">
              {segments.map((segment, index) => {
                const isLast = index === segments.length - 1;
                if (isLast || segment.to === undefined) {
                  return <li className="floway-breadcrumb-item floway-breadcrumb-item-current" key={`current-${index}`}>
                    {segment.renderCurrent
                      ? <h1 aria-current="page" className="floway-breadcrumb-current-heading">
                          {segment.renderCurrent()}
                        </h1>
                      : <TruncationTooltip content={segment.label} relationship="label">
                          {measureRef => (
                            <h1 aria-current="page" className="floway-breadcrumb-current" ref={measureRef}>
                              {segment.label}
                            </h1>
                          )}
                        </TruncationTooltip>}
                  </li>;
                }
                return <li className="floway-breadcrumb-item" key={`${index}-${segment.to}`}>
                  <AncestorSegment label={segment.label} to={segment.to} />
                  <BreadcrumbChevron />
                </li>;
              })}
            </ol>
          </nav>}
    </div>
    {actions !== undefined && <div className="flex items-center gap-2 flex-none max-[900px]:justify-start">
      {actions}
    </div>}
  </header>;
}
