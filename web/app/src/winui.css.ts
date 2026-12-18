import { navigationProgressCss } from './components/navigation-progress.css';
import { errorShellCss } from '@floway-dev/web-ui/critical-css';
import { winuiCss as baseWinuiCss } from '@floway-dev/web-winui/css';

export const winuiCss = [
  baseWinuiCss,
  errorShellCss,
  navigationProgressCss,
].join('\n');
