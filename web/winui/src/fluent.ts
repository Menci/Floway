// web/app/vite.config.ts keeps the whole Fluent family out of SSR
// externalization, so every consumer of this module sees the ESM namespace
// rather than one of Fluent's CommonJS entrypoints. The guard is what turns a
// regression in that wiring into a crash here instead of an undefined
// component deep in a tree.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-components/package.json#L89-L102
import * as fluentNamespace from '@fluentui/react-components';
import * as React from 'react';

import { withWinuiAppearance } from './winui/appearance';
import { withWinuiMotion } from './winui/presence';
import { withWinuiDrag } from './winui/switch-drag';
import { withTextTrim } from './winui/text-trim';
import { withWinuiToaster } from './winui/toaster';
import type { FluentComponents } from './winui/wrap';

if (!(fluentNamespace as Partial<FluentComponents>).FluentProvider) {
  throw new Error('@fluentui/react-components exposes no component surface.');
}

const baseFluentComponents: FluentComponents = withWinuiToaster(withWinuiDrag(
  withWinuiMotion(withWinuiAppearance(withTextTrim(fluentNamespace))),
));

export type OverridableFluentKey =
  | 'Tooltip'
  | 'Popover'
  | 'Menu'
  | 'Dropdown'
  | 'Combobox'
  | 'Dialog'
  | 'OverlayDrawer'
  | 'Option';

export type FluentComponentOverrides = Partial<Pick<FluentComponents, OverridableFluentKey>>;

let activeOverrides: FluentComponentOverrides = {};

const delegateFluent = <K extends OverridableFluentKey>(key: K): FluentComponents[K] => {
  const base = baseFluentComponents[key];
  const baseType = base as React.ElementType;
  const delegated = (props: Record<string, unknown>) =>
    React.createElement((activeOverrides[key] ?? baseType) as React.ElementType, props);
  return Object.assign(delegated, {
    displayName: (base as { displayName?: string }).displayName,
  }) as FluentComponents[K];
};

// Registers boot-time component decorators (such as the UI text editor freeze
// controller) while keeping module-level destructured references from
// `fluentComponents` valid without coupling WinUI to higher layers.
export const registerFluentOverrides = (
  buildOverrides: (base: FluentComponents) => FluentComponentOverrides,
): void => {
  activeOverrides = buildOverrides(baseFluentComponents);
};

// The app's Fluent component boundary, where text trimming, appearance
// stamping, motion substitution, Switch drag gesture, toaster replacement, and
// optional boot-time decorators reach every instance. `react-components`
// re-exports only the toast's component layer, so the state and hook layers
// the toaster is rebuilt from are imported from `@fluentui/react-toast` in
// ./winui/toaster.
export const fluentComponents: FluentComponents = {
  ...baseFluentComponents,
  Tooltip: delegateFluent('Tooltip'),
  Popover: delegateFluent('Popover'),
  Menu: delegateFluent('Menu'),
  Dropdown: delegateFluent('Dropdown'),
  Combobox: delegateFluent('Combobox'),
  Dialog: delegateFluent('Dialog'),
  OverlayDrawer: delegateFluent('OverlayDrawer'),
  Option: delegateFluent('Option'),
};
