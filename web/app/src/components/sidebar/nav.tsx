import type { NavItemProps } from '@fluentui/react-components';
import {
  DismissRegular,
  PanelLeftContractRegular,
  PanelLeftExpandRegular,
  ShareIos24Color,
} from '@fluentui/react-icons';
import { useId, useRef, useState } from 'react';
import type { MouseEventHandler, ReactElement } from 'react';
import { useLinkClickHandler, useLocation, useNavigation } from 'react-router';

import type { AuthUser } from '../../api/auth';
import { useTranslation } from '../../i18n/translation';
import { useAuthStore } from '../../stores/auth-store';
import { FlowayLogo } from '../logo';
import { UserAvatar } from '../users/avatar';
import { accountPage, dashboardPages, navGroups } from './pages';
import { pageNavigation } from '@floway-dev/web-lib';
import { ConfirmDialog, useDialogInvocation } from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Button,
  NavDrawer,
  NavDrawerBody,
  NavDrawerFooter,
  NavDrawerHeader,
  NavItem,
  NavSectionHeader,
  NavSelectionIndicator,
  Tooltip,
  makeStyles,
  mergeClasses,
} from '@floway-dev/web-winui';

const useStyles = makeStyles({
  // 36px is a floor so a two-line label lengthens the row instead of clipping.
  // Windows 11 Settings places a 20px-ink icon centered at 20px inside the pill
  // (10px from the pill leading edge, 7px after the 3px selection indicator)
  // with the label starting at 44px. Fluent's 24-cut carries ~20px of ink
  // inside a 24px box (~2px internal margin on each side), so paddingLeft 8px
  // + 24px icon + 12px gap lands the icon ink at 10..30px, label at 44px, and
  // gives a symmetric 40px rail slot (8 + 24 + 8) when collapsed.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L208
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L251
  // https://github.com/microsoft/MIDI/blob/d6b4a2f7176e3e31d542380e89f53109cd94d482/src/in-box/user-tools/midi-multitool/MainWindow.xaml#L172-L176
  item: {
    alignItems: 'center',
    gap: '12px',
    minHeight: '36px',
    overflow: 'hidden',
    paddingBottom: '6px',
    paddingLeft: '8px',
    paddingRight: '14px',
    paddingTop: '6px',
    // Fluent's sharedNavStyles writes invalid `align-items: top` on the grid
    // icon slot, which browsers drop to `normal` (top-aligned), and leaves
    // flex-shrink at 1 so the 14px trailing padding squeezes the slot to 20px
    // in the 40px collapsed rail; keep the 24px slot rigid and centered so
    // sub-24px icons like the 22px account avatar stay centered across both
    // expanded and collapsed states.
    '& > span:first-of-type': {
      alignItems: 'center',
      flexShrink: 0,
      fontSize: '24px',
      height: '24px',
      justifyItems: 'center',
      width: '24px',
    },
    '& svg': {
      height: '24px',
      width: '24px',
    },
  },
  // The label keeps its expanded line width (pane width less 90px: 32px list
  // padding, 8px item padding, 24px icon, 12px gap, 14px trailing padding;
  // 320px in the overlay drawer) so collapsing does not reflow lines. Instead
  // of snapping white-space on frame 0, max-height eases a two-line label back
  // to a single 36px row over the 200ms slide while opacity fades out in the
  // first half.
  itemLabel: {
    display: 'block',
    flexShrink: 0,
    maxHeight: '44px',
    maxWidth: 'calc(var(--floway-sidebar-width, 320px) - 90px)',
    opacity: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    transitionDelay: '0ms, calc(var(--winui-split-view-inline-duration) * 0.25)',
    transitionDuration: 'var(--winui-split-view-inline-duration), calc(var(--winui-split-view-inline-duration) * 0.75)',
    transitionProperty: 'max-height, opacity',
    transitionTimingFunction: 'var(--winui-split-view-inline-easing)',
    '@media (prefers-reduced-motion: reduce)': {
      transitionDelay: '0ms',
      transitionDuration: 'var(--winui-reduced-motion-duration)',
    },
  },
  itemLabelCollapsed: {
    maxHeight: '20px',
    opacity: 0,
    transitionDelay: '0ms, 0ms',
    transitionDuration: 'var(--winui-split-view-inline-duration), calc(var(--winui-split-view-inline-duration) / 2)',
  },
  // Optical left alignment across the sidebar: nav items sit inside 16px list
  // padding with 8px leading padding plus ~2px SVG icon inset, putting visible
  // icon ink at x = 26px. floway-blue.svg carries 6.07px of internal leading
  // margin at 44px (`69 / 500 * 44`), so paddingLeft 20px places the visible
  // brand mark on the same x = 26px axis as the section headers and icons
  // below (leaving x = 16px solely for the active pill edge and indicator).
  // The toggle button glides on a compositor transform aligned with the 200ms
  // pane clip: flush with the nav items' right edge when open (openWidth - 16)
  // and centered over the 40x36 rail slot (x = 16..56) when collapsed.
  collapsibleHeader: {
    paddingBottom: '16px',
    paddingLeft: '20px',
    paddingRight: '16px',
    paddingTop: '16px',
    position: 'relative',
  },
  logoSlot: {
    display: 'flex',
    flexShrink: 0,
    maxWidth: 'calc(var(--floway-sidebar-width, 300px) - 82px)',
    minWidth: 0,
    opacity: 1,
    overflow: 'hidden',
    transitionDelay: 'calc(var(--winui-split-view-inline-duration) / 2)',
    transitionDuration: 'calc(var(--winui-split-view-inline-duration) / 2)',
    transitionProperty: 'opacity',
    transitionTimingFunction: 'var(--winui-split-view-inline-easing)',
    '@media (prefers-reduced-motion: reduce)': {
      transitionDelay: '0ms',
      transitionDuration: 'var(--winui-reduced-motion-duration)',
    },
  },
  logoSlotCollapsed: {
    opacity: 0,
    pointerEvents: 'none',
    transitionDelay: '0ms',
  },
  toggleSlot: {
    left: '16px',
    position: 'absolute',
    top: '50%',
    transform: 'translate(calc(var(--floway-sidebar-width, 280px) - 72px), -50%)',
    transitionDuration: 'var(--winui-split-view-inline-duration)',
    transitionProperty: 'transform',
    transitionTimingFunction: 'var(--winui-split-view-inline-easing)',
    '@media (prefers-reduced-motion: reduce)': {
      transitionDuration: 'var(--winui-reduced-motion-duration)',
    },
  },
  toggleSlotCollapsed: {
    transform: 'translate(0px, -50%)',
  },
  // Matches the 40x36 hit box of every collapsed nav item below so hover and
  // focus visuals share the same column edges (x = 16..56), keeping icons
  // anchored horizontally across collapse and expand.
  toggleButton: {
    height: '36px',
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
    paddingTop: 0,
    width: '40px',
  },
  // WinUI's NavigationViewItemHeader is 40px tall and collapses to zero height
  // without adding a separator: opacity fades out in the first 100ms on
  // collapse and fades in over the second 100ms on expand, matching SplitView's
  // 200ms inline spline.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L230
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.xaml#L514-L558
  sectionHeaderWrap: {
    height: '40px',
    overflow: 'hidden',
    transitionDuration: 'var(--winui-split-view-inline-duration)',
    transitionProperty: 'height',
    transitionTimingFunction: 'var(--winui-split-view-inline-easing)',
    '@media (prefers-reduced-motion: reduce)': {
      transitionDuration: 'var(--winui-reduced-motion-duration)',
    },
  },
  sectionHeaderWrapCollapsed: {
    height: 0,
  },
  // 8px item paddingLeft + 2px internal SVG margin of 24Color icons = 10px,
  // landing section header stems at x = 26px in optical line with the icons
  // below and the Floway brand mark above.
  sectionHeader: {
    '--floway-nav-section-header-inset': '10px',
  },
  sectionHeaderText: {
    opacity: 1,
    transitionDelay: 'calc(var(--winui-split-view-inline-duration) / 2)',
    transitionDuration: 'calc(var(--winui-split-view-inline-duration) / 2)',
    transitionProperty: 'opacity',
    transitionTimingFunction: 'var(--winui-split-view-inline-easing)',
    '@media (prefers-reduced-motion: reduce)': {
      transitionDelay: '0ms',
      transitionDuration: 'var(--winui-reduced-motion-duration)',
    },
  },
  sectionHeaderTextCollapsed: {
    opacity: 0,
    transitionDelay: '0ms',
  },
  // ShareIos draws its tray opening upward. Turned a quarter clockwise the
  // arrow leaves to the right, which is the direction a sign-out reads in.
  signOutIcon: {
    transform: 'rotate(90deg)',
  },
});

// WinUI hangs the pill off the leading edge of the presenter's content root
// with no margin of its own.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L220-L222
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L600-L603
const NAV_INDICATOR_INSET = 0;

function SidebarLink({ collapsed = false, icon, label, onNavigate, pending, to }: {
  collapsed?: boolean | undefined;
  icon: NavItemProps['icon'];
  label: string;
  onNavigate?: (() => void) | undefined;
  pending: boolean;
  to: string;
}) {
  const styles = useStyles();
  const handleLinkClick = useLinkClickHandler(to, pageNavigation);
  const handleClick: MouseEventHandler<HTMLAnchorElement> = event => {
    const followsInThisView = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    handleLinkClick(event);
    if (followsInThisView) onNavigate?.();
  };
  const item = (
    <NavItem
      as="a"
      className={styles.item}
      data-nav-pending={pending || undefined}
      data-nav-value={to}
      href={to}
      icon={icon}
      onClick={handleClick}
      value={to}
    >
      <span
        aria-hidden={collapsed || undefined}
        className={mergeClasses(styles.itemLabel, collapsed && styles.itemLabelCollapsed)}
      >
        {label}
      </span>
    </NavItem>
  );
  return <RailTooltip collapsed={collapsed} label={label}>{item}</RailTooltip>;
}

// The tooltip wraps the item in both states and only shows in one. Put around
// it on collapsing, it would mount every item of the pane anew, and a new
// element has no label to fade out.
function RailTooltip({ children, collapsed, label }: { children: ReactElement; collapsed: boolean; label: string }) {
  const [asked, setAsked] = useState(false);
  return <Tooltip
    content={label}
    onVisibleChange={(_, data) => setAsked(data.visible)}
    positioning="after"
    relationship="label"
    visible={collapsed && asked}
  >
    {children}
  </Tooltip>;
}

export function Sidebar({
  collapsed = false,
  onNavigate,
  onToggleCollapse,
  user,
}: {
  collapsed?: boolean | undefined;
  onNavigate?: (() => void) | undefined;
  onToggleCollapse?: (() => void) | undefined;
  user: AuthUser;
}) {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const navigation = useNavigation();
  const logout = useAuthStore(state => state.logout);
  const styles = useStyles();
  const logoutDialog = useDialogInvocation<void>();
  // Signing out redirects away and unmounts this sidebar, so it waits for the
  // dialog's exit. The exit also runs on a dismissal, so only a confirmed one
  // signs out.
  const signOutConfirmed = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  // Color icons carry hardcoded gradient ids, so two mounted drawers would
  // collide on them; the separators React puts in useId() are illegal inside
  // url(#…).
  const iconIdPrefix = useId().replace(/[^a-zA-Z0-9]/g, '');
  const valueForPath = (path: string) =>
    dashboardPages.find(page => path === page.to || path.startsWith(`${page.to}/`))?.to ?? '';
  const selectedValue = valueForPath(pathname);
  const pendingValue = navigation.location ? valueForPath(navigation.location.pathname) : '';
  const visibleGroups = navGroups
    .filter(group => !group.adminOnly || user.isAdmin)
    .map(group => ({
      ...group,
      items: group.items.filter(item => (!item.adminOnly || user.isAdmin)
        && (!item.permissions || user.canViewPermissions)
        && (!item.upstreams || user.canViewUpstreams)),
    }))
    .filter(group => group.items.length > 0);
  const signOutLabel = t('auth.logout.label');
  const signOutItem = (
    <NavItem
      className={styles.item}
      icon={<ShareIos24Color className={styles.signOutIcon} idPrefix={iconIdPrefix} />}
      value="logout"
    >
      <span
        aria-hidden={collapsed || undefined}
        className={mergeClasses(styles.itemLabel, collapsed && styles.itemLabelCollapsed)}
      >
        {signOutLabel}
      </span>
    </NavItem>
  );

  return <>
    <NavDrawer
      aria-label={t('app.navigation.label')}
      className="!bg-transparent !h-full !max-w-none !w-full"
      density="medium"
      onNavItemSelect={(_, data) => {
        if (data.value === 'logout') {
          signOutConfirmed.current = false;
          logoutDialog.open();
        }
      }}
      open
      selectedValue={selectedValue}
      surfaceMotion={null}
      type="inline"
    >
      {onToggleCollapse && !onNavigate ? (
        <NavDrawerHeader className={mergeClasses('!bg-transparent', styles.collapsibleHeader)}>
          <div className="flex items-center min-h-11">
            <div
              aria-hidden={collapsed || undefined}
              className={mergeClasses(styles.logoSlot, collapsed && styles.logoSlotCollapsed)}
            >
              <FlowayLogo />
            </div>
            <div className={mergeClasses(styles.toggleSlot, collapsed && styles.toggleSlotCollapsed)}>
              <Tooltip
                content={t(collapsed ? 'app.navigation.expand' : 'app.navigation.collapse')}
                positioning={collapsed ? 'after' : 'below'}
                relationship="label"
              >
                <Button
                  appearance="subtle"
                  aria-expanded={!collapsed}
                  className={mergeClasses('flex-none', styles.toggleButton)}
                  icon={collapsed ? <PanelLeftExpandRegular /> : <PanelLeftContractRegular />}
                  onClick={onToggleCollapse}
                />
              </Tooltip>
            </div>
          </div>
        </NavDrawerHeader>
      ) : (
        <NavDrawerHeader className="!bg-transparent !pl-5 !pr-4 !py-4">
          <div className="flex items-center min-h-10">
            <FlowayLogo />
            {onNavigate && (
              <Button
                appearance="subtle"
                aria-label={t('app.navigation.close')}
                className="!ml-auto flex-none"
                icon={<DismissRegular />}
                onClick={onNavigate}
              />
            )}
          </div>
        </NavDrawerHeader>
      )}
      <NavDrawerBody className="!bg-transparent overflow-hidden !p-0">
        <ScrollArea axes="vertical" className="h-full min-h-0" contentClassName="px-4" noTabIndex resizesInMotion>
          <div className="relative" data-sidebar-list-clip="" ref={bodyRef}>
            <NavSelectionIndicator containerRef={bodyRef} inset={NAV_INDICATOR_INSET} otherListIs="below" selectedValue={selectedValue} />
            {visibleGroups.map((group, groupIndex) => (
              <div key={group.labelKey ?? groupIndex}>
                {group.labelKey && (
                  <div
                    aria-hidden={collapsed || undefined}
                    className={mergeClasses(styles.sectionHeaderWrap, collapsed && styles.sectionHeaderWrapCollapsed)}
                  >
                    <div className={mergeClasses(styles.sectionHeaderText, collapsed && styles.sectionHeaderTextCollapsed)}>
                      <NavSectionHeader className={styles.sectionHeader}>{t(group.labelKey)}</NavSectionHeader>
                    </div>
                  </div>
                )}
                <div className="grid gap-1">
                  {group.items.map(item => {
                    const Icon = item.icon;
                    return <SidebarLink
                      collapsed={collapsed}
                      icon={<Icon idPrefix={iconIdPrefix} />}
                      key={item.to}
                      label={t(item.labelKey)}
                      onNavigate={onNavigate}
                      pending={pendingValue === item.to}
                      to={item.to}
                    />;
                  })}
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>
      </NavDrawerBody>
      {/* No rule above these. NavigationView's separator for this seam is
          authored collapsed and revealed only when the menu and the footer
          compete for the pane's height, which is an overflow affordance rather
          than a grouping rule.
          https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.xaml#L375
          https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.cpp#L1585-L1626 */}
      <NavDrawerFooter className="!bg-transparent !gap-y-1 !px-4 !py-3">
        <div className="grid gap-y-1 relative w-full" data-sidebar-list-clip="" ref={footerRef}>
          <NavSelectionIndicator containerRef={footerRef} inset={NAV_INDICATOR_INSET} otherListIs="above" selectedValue={selectedValue} />
          {/* Full-bleed 22px disc balances circular optical mass against the
              ~20px painted ink of the 24-cut sidebar icons inside the 24px slot. */}
          <SidebarLink
            collapsed={collapsed}
            icon={<UserAvatar email={user.email} size={22} username={user.username} />}
            label={user.username}
            onNavigate={onNavigate}
            pending={pendingValue === accountPage.to}
            to={accountPage.to}
          />
          <RailTooltip collapsed={collapsed} label={signOutLabel}>{signOutItem}</RailTooltip>
        </div>
      </NavDrawerFooter>
    </NavDrawer>
    {logoutDialog.invocation && <ConfirmDialog
      open={logoutDialog.isOpen}
      actionLabel={t('auth.logout.action')}
      actionIntent="primary"
      key={logoutDialog.invocation.key}
      message={t('auth.logout.message')}
      onConfirm={() => { signOutConfirmed.current = true; logoutDialog.close(); }}
      onExited={() => { if (signOutConfirmed.current) void logout(); }}
      onOpenChange={open => { if (!open) logoutDialog.close(); }}
      title={t('auth.logout.title')}
    />}
  </>;
}
