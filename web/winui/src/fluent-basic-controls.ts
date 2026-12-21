import {
  Button as FluentButton,
  Card as FluentCard,
  Input as FluentInput,
  Link as FluentLink,
  MessageBar as FluentMessageBar,
  Text as FluentText,
} from '@fluentui/react-components';

import {
  mapControlSize,
  rootAndPrimary,
  rootIsPrimary,
  stampAppearance,
  stampAppearanceAndTextSize,
  stampTypography,
  wrapMessageBar,
} from './winui/appearance';
import { trimComponentLabel } from './winui/text-trim';

export const Button = /*#__PURE__*/ stampAppearanceAndTextSize(
  /*#__PURE__*/ trimComponentLabel(FluentButton),
  'secondary',
  rootIsPrimary,
  'medium',
  mapControlSize,
);
export const Card = /*#__PURE__*/ stampAppearance(FluentCard, 'filled', rootIsPrimary);
export const Input = /*#__PURE__*/ stampAppearanceAndTextSize(
  FluentInput,
  'outline',
  rootAndPrimary,
  'medium',
  mapControlSize,
);
export const Link = /*#__PURE__*/ stampAppearance(FluentLink, 'default', rootIsPrimary);
export const MessageBar = /*#__PURE__*/ wrapMessageBar(FluentMessageBar);
export const Text = /*#__PURE__*/ stampTypography(FluentText, 300);
