import { groupAvatarCss } from './styles/group-avatar.css';
import { scopeExpressionCss } from './styles/scope-expression.css';
import { telemetryRangeCss } from './styles/telemetry-range.css';
import { uiTextEditorCss } from '@floway-dev/web-ui-text-editor/css';
import { winuiCss as baseWinuiCss } from '@floway-dev/web-winui/css';

export const winuiCss = [
  baseWinuiCss,
  uiTextEditorCss,
  groupAvatarCss,
  scopeExpressionCss,
  telemetryRangeCss,
].join('\n');
