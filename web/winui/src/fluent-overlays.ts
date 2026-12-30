import {
  AccordionPanel as FluentAccordionPanel,
  Combobox as FluentCombobox,
  Dialog as FluentDialog,
  DialogSurface as FluentDialogSurface,
  Menu as FluentMenu,
  MenuItem as FluentMenuItem,
  MenuItemCheckbox as FluentMenuItemCheckbox,
  MenuItemRadio as FluentMenuItemRadio,
  NavItem as FluentNavItem,
  Option as FluentOption,
  OverlayDrawer as FluentOverlayDrawer,
  Popover as FluentPopover,
  PopoverSurface as FluentPopoverSurface,
  ProgressBar as FluentProgressBar,
  renderDropdown_unstable as fluentRenderDropdown_unstable,
  useComboboxContextValues as fluentUseComboboxContextValues,
  useDropdownStyles_unstable as fluentUseDropdownStyles_unstable,
  useDropdown_unstable as fluentUseDropdown_unstable,
} from '@fluentui/react-components';

import { mapControlSize, rootAndPrimary, stampAppearanceAndTextSize } from './winui/appearance';
import { wrapOpenSurfaceFreeze } from './winui/floating-freeze';
import { wrapOptionTextNormalization } from './winui/option-text';
import {
  wrapAccordionPanelMotion,
  wrapDialogMotion,
  wrapDialogSurfaceMotion,
  wrapMenuMotion,
  wrapOverlayDrawerMotion,
  wrapPopoverMotion,
  wrapPopoverSurfaceDismiss,
  wrapProgressBarMotion,
} from './winui/presence';
import { createSingleLineDropdown, trimComponentLabel } from './winui/text-trim';

export const AccordionPanel = /*#__PURE__*/ wrapAccordionPanelMotion(FluentAccordionPanel);
export const Combobox = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ stampAppearanceAndTextSize(FluentCombobox, 'outline', rootAndPrimary, 'medium', mapControlSize),
);
export const Dialog = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ wrapDialogMotion(FluentDialog),
);
export const DialogSurface = /*#__PURE__*/ wrapDialogSurfaceMotion(FluentDialogSurface);
const SingleLineDropdown = /*#__PURE__*/ createSingleLineDropdown({
  useDropdown: fluentUseDropdown_unstable,
  useContextValues: fluentUseComboboxContextValues,
  useStyles: fluentUseDropdownStyles_unstable,
  render: fluentRenderDropdown_unstable,
});

export const Dropdown = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ stampAppearanceAndTextSize(SingleLineDropdown, 'outline', rootAndPrimary, 'medium', mapControlSize),
);
export const Menu = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ wrapMenuMotion(FluentMenu),
);
export const MenuItem = /*#__PURE__*/ trimComponentLabel(FluentMenuItem);
export const MenuItemCheckbox = /*#__PURE__*/ trimComponentLabel(FluentMenuItemCheckbox);
export const MenuItemRadio = /*#__PURE__*/ trimComponentLabel(FluentMenuItemRadio);
export const NavItem = /*#__PURE__*/ trimComponentLabel(FluentNavItem);
export const Option = /*#__PURE__*/ wrapOptionTextNormalization(FluentOption);
export const OverlayDrawer = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ wrapOverlayDrawerMotion(FluentOverlayDrawer),
);
export const Popover = /*#__PURE__*/ wrapOpenSurfaceFreeze(
  /*#__PURE__*/ wrapPopoverMotion(FluentPopover),
);
export const PopoverSurface = /*#__PURE__*/ wrapPopoverSurfaceDismiss(FluentPopoverSurface);
export const ProgressBar = /*#__PURE__*/ wrapProgressBarMotion(FluentProgressBar);
