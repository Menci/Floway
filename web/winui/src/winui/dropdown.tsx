import {
  renderDropdown_unstable,
  useComboboxContextValues,
  useDropdownStyles_unstable,
  useDropdown_unstable,
  type DropdownProps,
  type ForwardRefComponent,
} from '@fluentui/react-components';
import { forwardRef } from 'react';

// Fluent resolves Dropdown's label inside `useDropdown` and renders it as a
// bare text node beside `expandIcon` inside a grid `<button>`, where CSS cannot
// apply `text-overflow` to the label alone.
export const createSingleLineDropdown = (): ForwardRefComponent<DropdownProps> =>
  Object.assign(
    forwardRef<HTMLButtonElement, DropdownProps>((props, ref) => {
      const baseState = useDropdown_unstable(props, ref);
      const contextValues = useComboboxContextValues(baseState);
      const styledState = useDropdownStyles_unstable(baseState);
      const label = styledState.button.children;
      const nextState = (typeof label === 'string' && label !== '') || typeof label === 'number'
        ? {
            ...styledState,
            button: {
              ...styledState.button,
              children: <span className="floway-dropdown-value">{label}</span>,
            },
          }
        : styledState;
      return renderDropdown_unstable(nextState, contextValues);
    }),
    { displayName: 'Dropdown' },
  );
