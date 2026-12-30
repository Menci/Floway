import type {
  ComboboxContextValues,
  CounterBadgeProps,
  CounterBadgeState,
  DropdownProps,
  DropdownState,
  ForwardRefComponent,
  JSXElement,
} from '@fluentui/react-components';
import { forwardRef, Fragment, isValidElement } from 'react';
import type { ForwardedRef, ReactNode } from 'react';

import { wrapFluent } from './wrap';

const trimLabel = (children: ReactNode) => {
  // Structured labels own their layout. Another block around an inline-flex
  // label would add a line box and change its height or baseline.
  if (children == null || typeof children === 'boolean' || children === '' || (isValidElement(children) && children.type !== Fragment)) return children;
  return <span className="floway-control-label">{children}</span>;
};

export const trimComponentLabel = <Component,>(component: Component): Component =>
  wrapFluent(component, (props: { children?: ReactNode }) => ({
    ...props,
    children: trimLabel(props.children),
  }));

export const wrapCounterBadgeLabel = <Component,>(
  component: Component,
  useCounterBadge: (props: CounterBadgeProps, ref: null) => CounterBadgeState,
): Component =>
  wrapFluent(component, (props: CounterBadgeProps) => {
    // Fluent owns count/overflow formatting and whether a zero or dot has
    // visible text. Reuse its resolved label without duplicating those rules.
    const state = useCounterBadge(props, null);
    return { ...props, children: trimLabel(state.root.children) };
  });

// WinUI ComboBox's ContentPresenter renders single-line (NoWrap) with ellipsis
// truncation when constrained. Fluent renders Dropdown's button value as a bare
// text node inside a grid `<button>`, where CSS cannot apply `text-overflow`
// directly, so recompose Fluent's official Dropdown hooks and wrap the resolved
// text label in a truncating span while leaving `expandIcon` untouched.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/ComboBox/ComboBox_themeresources.xaml#L578
export const createSingleLineDropdown = (hooks: {
  readonly useDropdown: (props: DropdownProps, ref: ForwardedRef<HTMLButtonElement>) => DropdownState;
  readonly useContextValues: (state: DropdownState) => ComboboxContextValues;
  readonly useStyles: (state: DropdownState) => DropdownState;
  readonly render: (state: DropdownState, contextValues: ComboboxContextValues) => JSXElement;
}): ForwardRefComponent<DropdownProps> => {
  return Object.assign(
    forwardRef<HTMLButtonElement, DropdownProps>((props, ref) => {
      const baseState = hooks.useDropdown(props, ref);
      const contextValues = hooks.useContextValues(baseState);
      const styledState = hooks.useStyles(baseState);
      const label = styledState.button.children;
      const nextState = label != null && typeof label !== 'boolean' && !isValidElement(label)
        ? {
            ...styledState,
            button: {
              ...styledState.button,
              children: <span className="floway-dropdown-value">{label}</span>,
            },
          }
        : styledState;
      return hooks.render(nextState, contextValues);
    }),
    { displayName: 'Dropdown' },
  );
};
