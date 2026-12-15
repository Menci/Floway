import { groupAvatarCss } from './styles/group-avatar.css';
import { monitoringRangeCss } from './styles/monitoring-range.css';
import { scopeExpressionCss } from './styles/scope-expression.css';
import { uiTextEditorCss } from '@floway-dev/web-ui-text-editor/css';
import { winuiCss as baseWinuiCss } from '@floway-dev/web-winui/css';

export const winuiCss = [
  baseWinuiCss,
  uiTextEditorCss,
  groupAvatarCss,
  scopeExpressionCss,
  monitoringRangeCss,
].join('\n');
