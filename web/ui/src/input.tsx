import { forwardRef, type ComponentProps } from 'react';

import { Input as FluentInput, mergeClasses } from '@floway-dev/web-winui';

// Fluent's minimum width and the wrapped input's own `min-width: auto` form an
// intrinsic floor that propagates up through every auto-sized grid track above
// the control, so a field in a fluid column can push its layout wider than the
// container. Zeroing both lets the column decide.
export const MIN_WIDTH_CLASS = '!min-w-[0px] [&_input]:!min-w-[0px]';

export const Input = forwardRef<HTMLInputElement, ComponentProps<typeof FluentInput>>(
  ({ className, ...props }, ref) => (
    <FluentInput {...props} className={mergeClasses(className, MIN_WIDTH_CLASS)} ref={ref} />
  ),
) as typeof FluentInput;
