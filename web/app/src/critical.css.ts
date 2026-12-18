import { gradientBackgroundCss } from './components/gradient-background.css';
import { loadingCss } from '@floway-dev/web-ui/critical-css';
import { baseFontStack } from '@floway-dev/web-winui/css';

// Fluent theme variables arrive in the cached stylesheet (`winui.css.ts`), so
// `<body>` and the boot spinner need `--fontFamilyBase` published inline before
// that stylesheet finishes downloading.
//
// The colour scheme is declared on `prefers-color-scheme: dark`: the dashboard
// follows the system and offers no override, so one query switches both the
// theme tokens and the user agent surfaces -- scrollbars, native controls, the
// canvas behind the first paint.
//
// ../vite.config.ts serves this module as `virtual:floway-critical.css` and
// evaluates this graph in Node, so nothing here may reach a browser module.
const documentCss = `
html, body { height: 100%; overflow: hidden; }
body { margin: 0; }
@media (prefers-color-scheme: dark) { html { color-scheme: dark; } }
*, *::before, *::after { box-sizing: border-box; }
:root { --fontFamilyBase: ${baseFontStack}; }
body { font-family: var(--fontFamilyBase); }
`;

export const criticalCss = [
  documentCss,
  gradientBackgroundCss,
  loadingCss,
].join('\n');
