import {
  AccordionHeader as FluentAccordionHeader,
  Avatar as FluentAvatar,
  Badge as FluentBadge,
  Checkbox as FluentCheckbox,
  Tab as FluentTab,
  TabList as FluentTabList,
  TableCellLayout as FluentTableCellLayout,
  TableRow as FluentTableRow,
  Tag as FluentTag,
  Textarea as FluentTextarea,
  ToggleButton as FluentToggleButton,
  ToolbarButton as FluentToolbarButton,
} from '@fluentui/react-components';

import {
  mapBadgeSize,
  mapControlSize,
  mapTagSize,
  rootAndPrimary,
  rootIsPrimary,
  stampAppearance,
  stampAppearanceAndTextSize,
  stampTextSize,
  stampTruncate,
  tagPrimaryTextSlot,
  wrapAccordionHeader,
  wrapAvatar,
  wrapCheckbox,
} from './winui/appearance';
import { trimComponentLabel } from './winui/text-trim';

export const AccordionHeader = /*#__PURE__*/ wrapAccordionHeader(FluentAccordionHeader);
export const Avatar = /*#__PURE__*/ wrapAvatar(FluentAvatar);
export const Badge = /*#__PURE__*/ stampTextSize(
  /*#__PURE__*/ trimComponentLabel(FluentBadge),
  'medium',
  rootIsPrimary,
  mapBadgeSize,
);
export const Checkbox = /*#__PURE__*/ wrapCheckbox(FluentCheckbox);
export const Tab = /*#__PURE__*/ trimComponentLabel(FluentTab);
export const TabList = /*#__PURE__*/ stampAppearance(FluentTabList, 'transparent', rootIsPrimary);
export const TableCellLayout = /*#__PURE__*/ stampTruncate(FluentTableCellLayout);
export const TableRow = /*#__PURE__*/ stampAppearance(FluentTableRow, 'none', rootIsPrimary);
export const Tag = /*#__PURE__*/ stampTextSize(FluentTag, 'medium', tagPrimaryTextSlot, mapTagSize);
export const Textarea = /*#__PURE__*/ stampAppearanceAndTextSize(
  FluentTextarea,
  'outline',
  rootAndPrimary,
  'medium',
  mapControlSize,
);
export const ToggleButton = /*#__PURE__*/ stampAppearanceAndTextSize(
  /*#__PURE__*/ trimComponentLabel(FluentToggleButton),
  'secondary',
  rootIsPrimary,
  'medium',
  mapControlSize,
);
export const ToolbarButton = /*#__PURE__*/ stampAppearance(
  /*#__PURE__*/ trimComponentLabel(FluentToolbarButton),
  'subtle',
  rootIsPrimary,
);
