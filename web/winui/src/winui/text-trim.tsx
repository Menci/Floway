import type { CounterBadgeProps, CounterBadgeState } from '@fluentui/react-components';
import { Fragment, isValidElement } from 'react';
import type { ReactNode } from 'react';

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
