import {
  Toast as FluentToast,
  ToastTitle as FluentToastTitle,
} from '@fluentui/react-components';
import type { Toaster as FluentToaster } from '@fluentui/react-components';

import { createWinuiToaster, wrapToast, wrapToastTitle } from './winui/toaster';

export const Toast: typeof FluentToast = /*#__PURE__*/ wrapToast(FluentToast);
export const Toaster: typeof FluentToaster = /*#__PURE__*/ createWinuiToaster();
export const ToastTitle: typeof FluentToastTitle = /*#__PURE__*/ wrapToastTitle(FluentToastTitle);
