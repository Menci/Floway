import { Tooltip as FluentTooltip } from '@fluentui/react-components';

import { wrapTooltipFreeze } from './winui/floating-freeze';

export const Tooltip = /*#__PURE__*/ wrapTooltipFreeze(FluentTooltip);
