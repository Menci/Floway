// web/app/vite.config.ts keeps the whole Fluent family out of SSR
// externalization, so every consumer of this module sees the ESM namespace
// rather than one of Fluent's CommonJS entrypoints. The guard is what turns a
// regression in that wiring into a crash here instead of an undefined
// component deep in a tree.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-components/package.json#L89-L102
import * as fluentNamespace from '@fluentui/react-components';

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

type FluentComponentsDecorator = (components: FluentComponents) => FluentComponents;

const decorators: FluentComponentsDecorator[] = [];
let resolvedFluentComponents: FluentComponents | null = null;

// Registers a boot-time decorator over the Fluent surface before any consumer
// reads `fluentComponents`. Keeping decoration lazy until first property read
// avoids per-render wrapper indirection when no decorator is installed, while
// failing loudly if called after a consumer has already destructured a symbol.
export const configureFluentComponents = (decorate: FluentComponentsDecorator): void => {
  if (resolvedFluentComponents !== null) {
    throw new Error('configureFluentComponents must be called before fluentComponents is first read.');
  }
  decorators.push(decorate);
};

const resolveFluentComponents = (): FluentComponents => {
  if (resolvedFluentComponents !== null) return resolvedFluentComponents;
  let current = baseFluentComponents;
  for (const decorate of decorators) current = decorate(current);
  resolvedFluentComponents = current;
  return current;
};

// The app's Fluent component boundary, where text trimming, appearance
// stamping, motion substitution, Switch drag gesture, toaster replacement, and
// optional boot-time decorators reach every instance. `react-components`
// re-exports only the toast's component layer, so the state and hook layers
// the toaster is rebuilt from are imported from `@fluentui/react-toast` in
// ./winui/toaster.
export const fluentComponents: FluentComponents = new Proxy({} as FluentComponents, {
  get(_target, prop, receiver) {
    return Reflect.get(resolveFluentComponents(), prop, receiver);
  },
  has(_target, prop) {
    return Reflect.has(resolveFluentComponents(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(resolveFluentComponents());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(resolveFluentComponents(), prop);
  },
});
