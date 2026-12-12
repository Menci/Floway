// WinUI 3 searchable menu flyout styling, modeled on Microsoft PowerToys
// Command Palette's FiltersDropDown and ContextMenu (flush FlyoutPresenter,
// borderless transparent SearchTextBoxStyle at top, 1px
// MenuFlyoutSeparatorBackground hairline, and a 300px max-height ListView
// below) paired with WinUI's ListViewItem/ComboBoxItem selection pill and
// subtle hover fills.
// https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/FiltersDropDown.xaml#L14-L99
// https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/ContextMenu.xaml#L25-L85
// https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Styles/TextBox.xaml#L16-L120
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/MenuFlyout_themeresources.xaml#L6-L13
import { selectionPill } from './selection-pill';
import { reducedMotion } from './selectors';

export const searchableMenuCss = `
/* Flush FlyoutPresenter surface (Padding="0", MinWidth="248").
   https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/FiltersDropDown.xaml#L20-L24
   https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/ContextMenu.xaml#L36 */
.fui-PopoverSurface.fui-PopoverSurface.floway-searchable-menu-surface {
  display: flex;
  flex-direction: column;
  max-width: min(360px, calc(100vw - 32px));
  min-width: 248px;
  overflow: hidden;
  padding: 0;
}

/* Borderless top search header matching PowerToys' SearchTextBoxStyle
   (Background="Transparent", BorderBrush="Transparent", BorderThickness="0",
   with Focused state border/background overrides removed).
   https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Styles/TextBox.xaml#L24-L88 */
.floway-searchable-menu-search {
  align-items: center;
  display: flex;
  gap: 10px;
  min-height: 36px;
  padding: 6px 8px 6px 15px;
}

.floway-searchable-menu-search-icon {
  align-items: center;
  color: var(--winui-text-fill-secondary);
  display: inline-flex;
  flex: 0 0 auto;
  justify-content: center;
}

.floway-searchable-menu-input {
  appearance: none;
  background: transparent;
  border: 0;
  color: var(--winui-text-fill-primary);
  flex: 1 1 auto;
  font: inherit;
  font-size: var(--fontSizeBase300);
  line-height: var(--lineHeightBase300);
  margin: 0;
  min-width: 0;
  outline: none;
  padding: 2px 0;
}

.floway-searchable-menu-input::placeholder {
  color: var(--winui-text-fill-secondary);
}

.floway-searchable-menu-clear {
  align-items: center;
  background: transparent;
  border: 0;
  border-radius: var(--winui-control-corner-radius);
  color: var(--winui-text-fill-secondary);
  cursor: pointer;
  display: inline-flex;
  flex: 0 0 auto;
  height: 24px;
  justify-content: center;
  padding: 0;
  transition:
    background-color var(--winui-control-faster-animation-duration) linear,
    color var(--winui-control-faster-animation-duration) linear;
  width: 24px;
}

.floway-searchable-menu-clear:hover {
  background-color: var(--winui-subtle-fill-secondary);
  color: var(--winui-text-fill-primary);
}

.floway-searchable-menu-clear:active {
  background-color: var(--winui-subtle-fill-tertiary);
  color: var(--winui-text-fill-tertiary);
}

/* 1px MenuFlyoutSeparatorBackground hairline between search input and list.
   https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/FiltersDropDown.xaml#L43-L46 */
.floway-searchable-menu-divider {
  background-color: var(--winui-divider-stroke-default);
  flex: 0 0 auto;
  height: 1px;
}

/* Scrollable list region capped at 300px matching FiltersDropDown.xaml.
   https://github.com/microsoft/PowerToys/blob/13ce65c1e76bf32f82c92095f1dbbade47567526/src/modules/cmdpal/Microsoft.CmdPal.UI/Controls/FiltersDropDown.xaml#L49 */
.floway-searchable-menu-list {
  display: flex;
  flex-direction: column;
  max-height: 300px;
  min-height: 0;
}

.floway-searchable-menu-viewport {
  flex: 1 1 auto;
  max-height: inherit;
  min-height: 0;
  width: 100%;
}

.floway-searchable-menu-content {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
}

/* Menu option rows use WinUI subtle fills driven exclusively by data-active so
   keyboard navigation, search auto-highlight, and pointer movement never leave
   two rows highlighted simultaneously. */
.floway-searchable-menu-item {
  align-items: center;
  background-color: var(--winui-subtle-fill-transparent);
  border: 0;
  border-radius: var(--winui-control-corner-radius);
  color: var(--winui-text-fill-primary);
  cursor: pointer;
  display: flex;
  font-size: var(--fontSizeBase300);
  gap: 10px;
  line-height: var(--lineHeightBase300);
  min-height: 32px;
  min-width: 0;
  padding: 6px 10px 6px 11px;
  position: relative;
  text-align: left;
  transition: background-color var(--winui-control-faster-animation-duration) linear;
  user-select: none;
  width: 100%;
}

.floway-searchable-menu-item[data-active='true'] {
  background-color: var(--winui-subtle-fill-secondary);
}

.floway-searchable-menu-item[data-active='true']:active {
  background-color: var(--winui-subtle-fill-tertiary);
}

/* WinUI 3 3px x 16px accent selection indicator on the currently open item.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/ComboBox/ComboBox_themeresources.xaml#L324-L325 */
.floway-searchable-menu-item[aria-selected='true']::before {
  background-color: var(--winui-accent-fill-default);
  content: '';
  inset-inline-start: 0;
  pointer-events: none;
  position: absolute;
${selectionPill('1.5px')}
}

.floway-searchable-menu-item-icon {
  align-items: center;
  color: inherit;
  display: inline-flex;
  flex: 0 0 auto;
  height: 16px;
  justify-content: center;
  width: 16px;
}

.floway-searchable-menu-item-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.floway-searchable-menu-empty {
  color: var(--winui-text-fill-secondary);
  font-size: var(--fontSizeBase300);
  line-height: var(--lineHeightBase300);
  padding: 12px 11px;
  text-align: center;
}

@media (forced-colors: active) {
  .floway-searchable-menu-item[data-active='true'] {
    background-color: Highlight;
    color: HighlightText;
  }

  .floway-searchable-menu-item[data-active='true'] .floway-searchable-menu-item-icon {
    color: HighlightText;
  }

  .floway-searchable-menu-item[aria-selected='true']::before {
    background-color: Highlight;
  }

  .floway-searchable-menu-item[aria-selected='true'][data-active='true']::before {
    background-color: HighlightText;
  }
}

${reducedMotion(['.floway-searchable-menu-clear', '.floway-searchable-menu-item'], 'transition-duration')}
`;
