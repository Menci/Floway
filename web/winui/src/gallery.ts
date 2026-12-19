// Fluent components used only by the dev-only WinUI gallery route and WinUI
// unit tests. Kept behind `@floway-dev/web-winui/gallery` so they stay out of
// production bundles and external plugin host contracts.
import {
  AlphaSlider as FluentAlphaSlider,
  Body1 as FluentBody1,
  Caption1 as FluentCaption1,
  Caption2 as FluentCaption2,
  CardHeader as FluentCardHeader,
  ColorArea as FluentColorArea,
  ColorPicker as FluentColorPicker,
  ColorSwatch as FluentColorSwatch,
  CounterBadge as FluentCounterBadge,
  DialogTrigger as FluentDialogTrigger,
  Divider as FluentDivider,
  EmptySwatch as FluentEmptySwatch,
  InlineDrawer as FluentInlineDrawer,
  MenuDivider as FluentMenuDivider,
  MenuGroup as FluentMenuGroup,
  MenuGroupHeader as FluentMenuGroupHeader,
  NavCategory as FluentNavCategory,
  NavCategoryItem as FluentNavCategoryItem,
  NavSubItem as FluentNavSubItem,
  NavSubItemGroup as FluentNavSubItemGroup,
  Select as FluentSelect,
  Subtitle1 as FluentSubtitle1,
  SwatchPicker as FluentSwatchPicker,
  TableSelectionCell as FluentTableSelectionCell,
  Title3 as FluentTitle3,
  ToastBody as FluentToastBody,
  ToastFooter as FluentToastFooter,
  ToolbarGroup as FluentToolbarGroup,
  ToolbarToggleButton as FluentToolbarToggleButton,
  useCounterBadge_unstable as fluentUseCounterBadge_unstable,
  useId as fluentUseId,
} from '@fluentui/react-components';

import {
  mapBadgeSize,
  mapControlSize,
  rootAndPrimary,
  rootIsPrimary,
  stampAppearance,
  stampAppearanceAndTextSize,
  stampTextSize,
  stampTypography,
  wrapTableSelectionCell,
} from './winui/appearance';
import { wrapNavCategoryItemMotion } from './winui/presence';
import { trimComponentLabel, wrapCounterBadgeLabel } from './winui/text-trim';

export const AlphaSlider = FluentAlphaSlider;
export const Body1 = /*#__PURE__*/ stampTypography(FluentBody1, 300);
export const Caption1 = /*#__PURE__*/ stampTypography(FluentCaption1, 200);
export const Caption2 = /*#__PURE__*/ stampTypography(FluentCaption2, 100);
export const CardHeader = FluentCardHeader;
export const ColorArea = FluentColorArea;
export const ColorPicker = FluentColorPicker;
export const ColorSwatch = FluentColorSwatch;
export const CounterBadge = /*#__PURE__*/ stampTextSize(
  /*#__PURE__*/ wrapCounterBadgeLabel(FluentCounterBadge, fluentUseCounterBadge_unstable),
  'medium',
  rootIsPrimary,
  mapBadgeSize,
);
export const DialogTrigger = FluentDialogTrigger;
export const Divider = FluentDivider;
export const EmptySwatch = FluentEmptySwatch;
export const InlineDrawer = FluentInlineDrawer;
export const MenuDivider = FluentMenuDivider;
export const MenuGroup = FluentMenuGroup;
export const MenuGroupHeader = FluentMenuGroupHeader;
export const NavCategory = FluentNavCategory;
export const NavCategoryItem = /*#__PURE__*/ wrapNavCategoryItemMotion(
  /*#__PURE__*/ trimComponentLabel(FluentNavCategoryItem),
);
export const NavSubItem = /*#__PURE__*/ trimComponentLabel(FluentNavSubItem);
export const NavSubItemGroup = FluentNavSubItemGroup;
export const Select = /*#__PURE__*/ stampAppearanceAndTextSize(
  FluentSelect,
  'outline',
  rootAndPrimary,
  'medium',
  mapControlSize,
);
export const Subtitle1 = /*#__PURE__*/ stampTypography(FluentSubtitle1, 500);
export const SwatchPicker = FluentSwatchPicker;
export const TableSelectionCell = /*#__PURE__*/ wrapTableSelectionCell(FluentTableSelectionCell);
export const Title3 = /*#__PURE__*/ stampTypography(FluentTitle3, 600);
export const ToastBody = FluentToastBody;
export const ToastFooter = FluentToastFooter;
export const ToolbarGroup = FluentToolbarGroup;
export const ToolbarToggleButton = /*#__PURE__*/ stampAppearance(
  /*#__PURE__*/ trimComponentLabel(FluentToolbarToggleButton),
  'subtle',
  rootIsPrimary,
);
export const useId = fluentUseId;
