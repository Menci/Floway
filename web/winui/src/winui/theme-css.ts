import { winuiDarkTheme, winuiLightTheme } from './theme';

// Emits Fluent's theme custom properties statically on `:root` (light) and
// `@media (prefers-color-scheme: dark)` (dark diffs) into the cached stylesheet.
// Passing `EMPTY_THEME` to `<FluentProvider>` then keeps the prerendered
// `index.html` free of 20+ KiB of inline light-mode variables and eliminates
// dark-mode hydration style-tag thrash and runtime `legacyTheme()` work.
const formatDeclarations = (entries: readonly [string, string | number][]): string =>
  entries.map(([token, value]) => `  --${token}: ${value};`).join('\n');

const lightEntries = Object.entries(winuiLightTheme) as [string, string | number][];
const darkDiffEntries = (Object.entries(winuiDarkTheme) as [string, string | number][])
  .filter(([token, value]) => (winuiLightTheme as Record<string, string | number>)[token] !== value);

export const fluentThemeCss = `:root {\n${formatDeclarations(lightEntries)}\n}\n\n@media (prefers-color-scheme: dark) {\n  :root {\n${formatDeclarations(darkDiffEntries)}\n  }\n}\n`;
