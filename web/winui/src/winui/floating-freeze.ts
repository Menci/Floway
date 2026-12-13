import * as React from 'react';

import { wrapFluent } from './wrap';
import type { FluentComponents, PropCarrier } from './wrap';

interface OpenCarrier extends PropCarrier {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (event: unknown, data: { open: boolean }) => void;
}

interface VisibleCarrier extends PropCarrier {
  visible?: boolean;
  onVisibleChange?: (event: unknown, data: { visible: boolean }) => void;
}

let frozen = false;

// Marks a subtree (such as an inspector overlay) whose own floating controls
// remain dismissible while external floating surfaces are frozen open.
export const FloatingFreezeExemptContext = React.createContext(false);

export const setFloatingSurfaceFreeze = (active: boolean): void => {
  frozen = active;
};

// Holds Fluent UI v9 floating controls (tooltips, popovers, menus, dialogs,
// drawers) open while a top-layer tool freezes dismissal.
export const withFloatingSurfaceFreeze = (components: FluentComponents): FluentComponents => {
  const wrapOpenSurface = <Component>(component: Component): Component =>
    wrapFluent(component, (props: OpenCarrier) => {
      const exempt = React.useContext(FloatingFreezeExemptContext);
      const controlled = props.open !== undefined;
      const [uncontrolledOpen, setUncontrolledOpen] = React.useState<boolean>(() => Boolean(props.defaultOpen));
      const currentOpen = controlled ? Boolean(props.open) : uncontrolledOpen;
      const { defaultOpen: _droppedDefaultOpen, ...rest } = props;

      return {
        ...rest,
        open: currentOpen,
        onOpenChange: (event: unknown, data: { open: boolean }) => {
          if (!exempt && !data.open && frozen) return;
          if (!controlled) setUncontrolledOpen(data.open);
          props.onOpenChange?.(event, data);
        },
      };
    });

  const wrapTooltipSurface = <Component>(component: Component): Component =>
    wrapFluent(component, (props: VisibleCarrier) => {
      const exempt = React.useContext(FloatingFreezeExemptContext);
      const controlled = props.visible !== undefined;
      const [uncontrolledVisible, setUncontrolledVisible] = React.useState(false);
      const currentVisible = controlled ? Boolean(props.visible) : uncontrolledVisible;

      return {
        ...props,
        visible: currentVisible,
        onVisibleChange: (event: unknown, data: { visible: boolean }) => {
          if (!exempt && !data.visible && frozen) return;
          if (!controlled) setUncontrolledVisible(data.visible);
          props.onVisibleChange?.(event, data);
        },
      };
    });

  return {
    ...components,
    Tooltip: wrapTooltipSurface(components.Tooltip),
    Popover: wrapOpenSurface(components.Popover),
    Menu: wrapOpenSurface(components.Menu),
    Dropdown: wrapOpenSurface(components.Dropdown),
    Combobox: wrapOpenSurface(components.Combobox),
    Dialog: wrapOpenSurface(components.Dialog),
    OverlayDrawer: wrapOpenSurface(components.OverlayDrawer),
  };
};
