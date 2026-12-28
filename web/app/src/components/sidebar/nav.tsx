import type { NavItemProps } from '@fluentui/react-components';
import {
  DismissRegular,
  PanelLeftContractRegular,
  PanelLeftExpandRegular,
  ShareIos20Color,
} from '@fluentui/react-icons';
import { useId, useRef, useState } from 'react';
import type { MouseEventHandler, ReactElement } from 'react';
import { useLinkClickHandler, useLocation, useNavigation } from 'react-router';

import type { AuthUser } from '../../api/auth';
import { useTranslation } from '../../i18n/translation';
import { useAuthStore } from '../../stores/auth-store';
import { FlowayLogo } from '../logo';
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
  // 36px is a floor rather than a fixed height, so a two-line label lengthens
  // the row instead of being cut. The left-pane template's 40px icon column
  // plus the presenter's 4 puts the label at 44; Fluent's icon slot is 20px
  // wide, so the gap carrying the label to that 44 is 12 rather than 16.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L208
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L217
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L219
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L251
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L604-L616
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationViewItemPresenter.cpp#L286-L290
  item: {
    alignItems: 'center',
    gap: '12px',
    minHeight: '36px',
    overflow: 'hidden',
    paddingBottom: '8px',
    paddingLeft: '12px',
    paddingRight: '14px',
    paddingTop: '8px',
  },
  // The label keeps its expanded line width (pane width less 78px: 20px list
  // padding, 12px item padding, 20px icon, 12px gap, 14px trailing padding;
  // 320px in the overlay drawer) so collapsing does not reflow lines. Instead
  // of snapping white-space on frame 0, max-height eases a two-line label back
  // to a single 36px row over the 200ms slide while opacity fades out in the
  // first half.
  itemLabel: {
    display: 'block',
    flexShrink: 0,
    maxHeight: '44px',
    maxWidth: 'calc(var(--floway-sidebar-width, 320px) - 78px)',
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
  // Preserves the Windows 11 Settings spacious brand header in the open pane
  // (intentional departure from NavigationView's top-left PaneToggleButton).
  // The toggle button glides on a compositor transform aligned with the 200ms
  // pane clip: flush with the nav items' right edge when open (openWidth - 10)
  // and centered over the 44x36 rail slot (x = 10..54) when collapsed.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.xaml#L186-L202
  collapsibleHeader: {
    paddingBottom: '16px',
    paddingLeft: '20px',
    paddingRight: '10px',
    paddingTop: '16px',
    position: 'relative',
  },
  logoSlot: {
    display: 'flex',
    flexShrink: 0,
    maxWidth: 'calc(var(--floway-sidebar-width, 320px) - 82px)',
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
    left: '10px',
    position: 'absolute',
    top: '50%',
    transform: 'translate(calc(var(--floway-sidebar-width, 260px) - 64px), -50%)',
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
  // Matches the 44x36 hit box of every collapsed nav item below so hover and
  // focus visuals share the same column edges (x = 10..54), the way
  // PaneToggleButtonWidth/Height match NavigationViewItem in WinUI.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView_themeresources.xaml#L204-L209
  toggleButton: {
    height: '36px',
    paddingBottom: 0,
    paddingLeft: 0,
    paddingRight: 0,
    paddingTop: 0,
    width: '44px',
  },
  // WinUI's NavigationViewItemHeader collapses to zero height without adding
  // a separator: opacity fades out in the first 100ms on collapse and fades in
  // over the second 100ms on expand, matching SplitView's 200ms inline spline.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/NavigationView/NavigationView.xaml#L514-L558
  sectionHeaderWrap: {
    height: '36px',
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

const AccountIcon = accountPage.icon;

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
      icon={<ShareIos20Color className={styles.signOutIcon} idPrefix={iconIdPrefix} />}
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
        <NavDrawerHeader className="!bg-transparent !px-5 !py-4">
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
        <ScrollArea axes="vertical" className="h-full min-h-0" contentClassName="px-[10px]" noTabIndex resizesInMotion>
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
                      <NavSectionHeader>{t(group.labelKey)}</NavSectionHeader>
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
      <NavDrawerFooter className="!bg-transparent !gap-y-1 !px-[10px] !py-3">
        <div className="grid gap-y-1 relative w-full" data-sidebar-list-clip="" ref={footerRef}>
          <NavSelectionIndicator containerRef={footerRef} inset={NAV_INDICATOR_INSET} otherListIs="above" selectedValue={selectedValue} />
          <SidebarLink
            collapsed={collapsed}
            icon={<AccountIcon idPrefix={iconIdPrefix} />}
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
