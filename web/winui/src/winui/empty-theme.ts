import type { Theme } from '@fluentui/react-components';

// Empty theme object passed to `<FluentProvider>` when Fluent CSS custom
// properties are published statically on `:root` via `./theme-css.ts`.
// Passing `{}` rather than `undefined` suppresses FluentProvider's dev warning
// while emitting an empty rule instead of 20 KiB of inline variables.
export const EMPTY_THEME = {} as Theme;
