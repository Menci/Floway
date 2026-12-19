// WinUI 3 BreadcrumbBar styled as a Windows 11 Settings page header (Title ramp
// 28px/36px SemiBold, 16px ChevronRightMed separator with 7,4,8,0 padding,
// parent items at TextFillColorSecondary brightening to primary on hover, and a
// non-interactive current-page title at TextFillColorPrimary).
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Breadcrumb/BreadcrumbBar_themeresources.xaml#L4-L34
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Breadcrumb/BreadcrumbBar.xaml#L158-L197
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Breadcrumb/BreadcrumbBar.xaml#L262-L325
// https://github.com/microsoft/PowerToys/blob/166f1ea31c01e825ffdf6fc790072bd3e0107937/src/modules/cmdpal/Microsoft.CmdPal.UI/Settings/SettingsWindow.xaml#L238-L246
// https://github.com/microsoft/devhome/blob/d52734ce0e33a82af3313d24c3c2979c37b68bab/src/Styles/BreadcrumbBar.xaml#L13-L40
export const breadcrumbCss = `
.floway-breadcrumb-list {
  align-items: center;
  display: flex;
  flex-wrap: nowrap;
  list-style: none;
  margin: 0;
  min-width: 0;
  padding: 0;
}

.floway-breadcrumb-item {
  align-items: center;
  display: inline-flex;
  flex: 0 0 auto;
  min-width: 0;
}

/* Overflowing long page titles trim on the final segment, matching WinUI's
   PART_ContentColumn Width="*" fix.
   https://github.com/microsoft/microsoft-ui-xaml/commit/e3c555a5378f9f2b8319d978ff76369fb2994983 */
.floway-breadcrumb-item-current {
  flex: 1 1 auto;
  min-width: 0;
}

.floway-breadcrumb-link,
.floway-breadcrumb-current {
  border-radius: var(--winui-control-corner-radius);
  font-size: var(--fontSizeHero700);
  font-weight: var(--fontWeightSemibold);
  line-height: var(--lineHeightHero700);
  margin: 0;
  padding: 3px 1px;
}

.floway-breadcrumb-link {
  background: transparent;
  border: 0;
  color: var(--winui-text-fill-secondary);
  cursor: pointer;
  display: inline-flex;
  text-decoration: none;
  transition: color var(--winui-control-faster-animation-duration) linear;
  white-space: nowrap;
}

.floway-breadcrumb-link:hover {
  color: var(--winui-text-fill-primary);
}

.floway-breadcrumb-link:active {
  color: var(--winui-text-fill-tertiary);
}

.floway-breadcrumb-link:focus-visible {
  box-shadow: 0 0 0 var(--winui-focus-visual-secondary-thickness) var(--winui-focus-stroke-inner);
  color: var(--winui-text-fill-primary);
  outline: var(--winui-focus-visual-primary-thickness) solid var(--winui-focus-stroke-outer);
  outline-offset: var(--winui-focus-visual-secondary-thickness);
}

.floway-breadcrumb-current {
  color: var(--winui-text-fill-primary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.floway-breadcrumb-current-heading {
  display: flex;
  margin: 0;
  max-width: 100%;
  min-width: 0;
}

/* Interactive current-segment switcher trigger. Keeps the exact 28px/36px Title
   ramp and 42px vertical box height as .floway-breadcrumb-current, pulling its
   5px extra horizontal padding outward so the label text sits at the same x
   coordinate as a static leaf while exposing a subtle WinUI pill on hover/open.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Breadcrumb/BreadcrumbBar_themeresources.xaml#L4-L34
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L229-L231 */
.floway-breadcrumb-trigger {
  align-items: center;
  background-color: var(--winui-subtle-fill-transparent);
  border: 0;
  border-radius: var(--winui-control-corner-radius);
  color: var(--winui-text-fill-primary);
  cursor: pointer;
  display: inline-flex;
  font: inherit;
  font-size: var(--fontSizeHero700);
  font-weight: var(--fontWeightSemibold);
  gap: 6px;
  line-height: var(--lineHeightHero700);
  margin: 0 -5px;
  max-width: calc(100% + 10px);
  min-width: 0;
  padding: 3px 6px;
  transition: background-color var(--winui-control-faster-animation-duration) linear;
}

.floway-breadcrumb-trigger:hover,
.floway-breadcrumb-trigger[aria-expanded='true'] {
  background-color: var(--winui-subtle-fill-secondary);
}

.floway-breadcrumb-trigger:active {
  background-color: var(--winui-subtle-fill-tertiary);
}

.floway-breadcrumb-trigger:focus-visible {
  box-shadow: 0 0 0 var(--winui-focus-visual-secondary-thickness) var(--winui-focus-stroke-inner);
  outline: var(--winui-focus-visual-primary-thickness) solid var(--winui-focus-stroke-outer);
  outline-offset: var(--winui-focus-visual-secondary-thickness);
}

.floway-breadcrumb-trigger-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Matches BreadcrumbBarChevronFontSize (16px) and optical vertical centering
   against the 28px Title cap height, rotating on the shared Expander/Nav
   chevron timing when expanded. */
.floway-breadcrumb-trigger-chevron {
  align-items: center;
  color: var(--winui-text-fill-secondary);
  display: inline-flex;
  flex: 0 0 auto;
  justify-content: center;
  margin-top: 4px;
  transition:
    color var(--winui-control-faster-animation-duration) linear,
    rotate var(--winui-chevron-turn-duration) var(--winui-chevron-turn-easing);
}

.floway-breadcrumb-trigger:hover .floway-breadcrumb-trigger-chevron,
.floway-breadcrumb-trigger[aria-expanded='true'] .floway-breadcrumb-trigger-chevron {
  color: var(--winui-text-fill-primary);
}

.floway-breadcrumb-trigger:active .floway-breadcrumb-trigger-chevron {
  color: var(--winui-text-fill-tertiary);
}

.floway-breadcrumb-trigger[aria-expanded='true'] .floway-breadcrumb-trigger-chevron {
  rotate: 180deg;
}

/* BreadcrumbBarChevronFontSize = 16px, BreadcrumbBarChevronPadding = 7,4,8,0
   (left 7, top 4, right 8, bottom 0) optically centering ChevronRightMed
   against 28px Title cap height. */
.floway-breadcrumb-chevron {
  align-items: center;
  color: var(--winui-text-fill-secondary);
  display: inline-flex;
  flex: 0 0 auto;
  justify-content: center;
  padding: 4px 8px 0 7px;
  user-select: none;
}

@media (prefers-reduced-motion: reduce) {
  .floway-breadcrumb-link,
  .floway-breadcrumb-trigger,
  .floway-breadcrumb-trigger-chevron {
    transition-duration: var(--winui-reduced-motion-duration);
  }
}
`;
