import { Switch as FluentSwitch } from '@fluentui/react-components';

import { rootAndPrimary, stampSize } from './winui/appearance';
import { wrapSwitchDrag } from './winui/switch-drag';

export const Switch = /*#__PURE__*/ wrapSwitchDrag(
  /*#__PURE__*/ stampSize(FluentSwitch, 'medium', rootAndPrimary),
);
