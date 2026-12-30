// Fluent v9 resolves `appearance` into hashed Griffel atoms and keeps it off the
// DOM, so no CSS selector can name a variant. These wrappers put the resolved
// value back as `data-winui-*` for `winui/controls/*.css.ts` to address, and
// swap the artwork Fluent picks where WinUI picks another.
import { mergeCallbacks, slot as fluentSlot, useIsomorphicLayoutEffect, useMergedRefs } from '@fluentui/react-components';
import type { AvatarProps, SlotRenderFunction } from '@fluentui/react-components';
import { CheckmarkCircleFilled, ChevronDown12Regular, DismissCircleFilled, ErrorCircleFilled, InfoFilled } from '@fluentui/react-icons';
import * as React from 'react';

import { wrapFluent } from './wrap';
import type { PropCarrier } from './wrap';

export const winuiAppearanceAttribute = 'data-winui-appearance';
export const winuiIntentAttribute = 'data-winui-intent';
const winuiSizeAttribute = 'data-winui-size';
export const winuiTextSizeAttribute = 'data-winui-text-size';
export const winuiFontAttribute = 'data-winui-font';
export const winuiWrapAttribute = 'data-winui-wrap';
export const winuiTruncateAttribute = 'data-winui-truncate';
const winuiSeverityMarkAttribute = 'data-winui-severity-mark';
export const winuiCheckedAttribute = 'data-winui-checked';
const winuiAvatarImageLoadedAttribute = 'data-winui-avatar-image-loaded';
const winuiAvatarImageFrameAttribute = 'data-winui-avatar-image-frame';

export type SeverityIntent = 'error' | 'warning' | 'success' | 'info';
interface IntentCarrier { intent?: SeverityIntent; icon?: unknown }
type CheckedState = boolean | 'mixed';
interface CheckedCarrier {
  checked?: CheckedState;
  defaultChecked?: CheckedState;
  onChange?: (ev: React.ChangeEvent<HTMLInputElement>, data: { checked: CheckedState }) => void;
}

// Every InfoBar severity is a circle in WinUI, where Fluent reaches for a
// diamond and a triangle in two of the four places — a different pair per
// control, so the map is stated once and every severity-carrying control is
// routed through it.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L70-L74
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar.xaml#L107-L110
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-message-bar/library/src/components/MessageBar/getIntentIcon.tsx#L7-L19
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-toast/library/src/components/ToastTitle/useToastTitle.ts#L47-L60
const severityIcons: Record<SeverityIntent, React.ComponentType> = {
  error: DismissCircleFilled,
  warning: ErrorCircleFilled,
  success: CheckmarkCircleFilled,
  info: InfoFilled,
};

// The mark is stamped as well as filled in. Only the standard mark is a
// silhouette with the symbol as negative space, so only it may take the disc
// ./controls/severity.ts paints behind the slot; a caller's own artwork would
// wear the disc in front of the card.
export const severityMark = (intent: SeverityIntent) => ({
  children: React.createElement(severityIcons[intent]),
  [winuiSeverityMarkAttribute]: '',
});

// A tri-state check box carries its mixed state only as the input's
// `indeterminate` property, which Fluent assigns from a layout effect keyed on
// that state. The browser clears the property on user activation, and the
// effect does not re-run while the state stays mixed, so `:indeterminate` is
// gone for good on a box held at mixed while Fluent keeps painting mixed. The
// resolved tri-state is stamped instead, and ./controls/choice.css.ts reads
// the stamp rather than the property.
//
// Fluent's own resolution is mirrored here: the prop wins where it is given,
// otherwise the last value its onChange reported, seeded from defaultChecked.
// https://html.spec.whatwg.org/multipage/input.html#the-input-element:legacy-pre-activation-behavior
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-checkbox/library/src/components/Checkbox/useCheckbox.tsx#L163-L169
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-checkbox/library/src/components/Checkbox/useCheckbox.tsx#L93-L97
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-checkbox/library/src/components/Checkbox/useCheckbox.tsx#L152-L156
const useCheckedProps = (props: CheckedCarrier) => {
  const [uncontrolled, setUncontrolled] = React.useState<CheckedState>(props.defaultChecked ?? false);
  const checked = props.checked ?? uncontrolled;

  return {
    ...props,
    [winuiCheckedAttribute]: String(checked),
    onChange: (ev: React.ChangeEvent<HTMLInputElement>, data: { checked: CheckedState }) => {
      setUncontrolled(data.checked);
      props.onChange?.(ev, data);
    },
  };
};

// Where the root is not the primary slot, `getPartitionedNativeProps` forwards a
// top-level `data-*` to the inner `<input>`/`<textarea>`/`<select>` instead of
// the `.fui-*` root, so those name `root` and get stamped twice. SplitButton's
// root is a plain `<div>` whose `.fui-Button` children are unreachable otherwise.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-utilities/src/utils/getNativeElementProps.ts#L86-L118
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-button/library/src/components/SplitButton/useSplitButton.ts#L32-L57
export const rootIsPrimary: readonly string[] = [];
export const rootAndPrimary = ['root'] as const;
export const tagPrimaryTextSlot = ['primaryText'] as const;

export const mapControlSize = (raw: string): string => {
  switch (raw) {
  case 'small': return '200';
  case 'large': return '400';
  default: return '300';
  }
};

export const mapBadgeSize = (raw: string): string => {
  switch (raw) {
  case 'tiny':
  case 'extra-small':
  case 'small': return '100';
  default: return '200';
  }
};

export const mapTagSize = (raw: string): string => {
  switch (raw) {
  case 'extra-small':
  case 'small': return '200';
  default: return '300';
  }
};

// Only a props object can take one more prop by merging; Fluent's own
// normalization folds the other shorthand forms into `{ children: value }`.
// `null` is left alone — merging into it would render a suppressed slot back.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-utilities/src/compose/slot.ts#L82-L93
const resolveSlotProps = (value: unknown): PropCarrier | undefined =>
  (fluentSlot.resolveShorthand as (value: unknown) => PropCarrier | undefined)(value);

interface StampAxis {
  prop: string;
  attribute: string;
  fallback: string;
  slots: readonly string[];
  map?: (raw: string) => string;
}

const stamp = <Component>(component: Component, ...axes: readonly StampAxis[]): Component =>
  wrapFluent(component, (props: PropCarrier) => {
    const rootMarks: PropCarrier = {};
    const slotMarks = new Map<string, PropCarrier>();

    for (const axis of axes) {
      const raw = String(props[axis.prop] ?? axis.fallback);
      const value = axis.map ? axis.map(raw) : raw;
      rootMarks[axis.attribute] = value;
      for (const slotName of axis.slots) {
        if (props[slotName] === null) continue;
        const marks = slotMarks.get(slotName) ?? {};
        marks[axis.attribute] = value;
        slotMarks.set(slotName, marks);
      }
    }

    const stampedSlotProps: PropCarrier = {};
    for (const [name, marks] of slotMarks) {
      stampedSlotProps[name] = { ...resolveSlotProps(props[name]), ...marks };
    }

    return { ...props, ...rootMarks, ...stampedSlotProps };
  });

export const stampAppearance = <Component>(
  component: Component,
  fallback: string,
  slots: readonly string[],
): Component => stamp(component, { prop: 'appearance', attribute: winuiAppearanceAttribute, fallback, slots });

export const stampSize = <Component>(
  component: Component,
  fallback: string,
  slots: readonly string[],
): Component => stamp(component, { prop: 'size', attribute: winuiSizeAttribute, fallback, slots });

export const stampTextSize = <Component>(
  component: Component,
  fallback: string,
  slots: readonly string[],
  map: (raw: string) => string,
): Component => stamp(component, { prop: 'size', attribute: winuiTextSizeAttribute, fallback, slots, map });

export const stampAppearanceAndTextSize = <Component>(
  component: Component,
  fallbackAppearance: string,
  slots: readonly string[],
  fallbackSize: string,
  mapSize: (raw: string) => string,
): Component => stamp(
  component,
  { prop: 'appearance', attribute: winuiAppearanceAttribute, fallback: fallbackAppearance, slots },
  { prop: 'size', attribute: winuiTextSizeAttribute, fallback: fallbackSize, slots, map: mapSize },
);

// Fluent's typography components resolve `size`, `font`, `wrap`, and `truncate`
// to hashed Griffel atoms. Stamping them lets monospace.css.ts scale monospace
// steps and lets text.css.ts replace Fluent's two-axis `overflow: hidden` with
// inline-only clipping without losing single-line nowrap semantics.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-text/library/src/components/Text/useText.ts#L19-L26
export const stampTypography = <Component>(component: Component, defaultSize: number): Component =>
  wrapFluent(component, (props: PropCarrier) => ({
    ...props,
    [winuiTextSizeAttribute]: String(props.size ?? defaultSize),
    ...(props.font === 'monospace' ? { [winuiFontAttribute]: 'monospace' } : {}),
    ...(props.wrap === false ? { [winuiWrapAttribute]: 'false' } : {}),
    ...(props.truncate === true ? { [winuiTruncateAttribute]: '' } : {}),
  }));

// Fluent's TableCellLayout resolves `truncate` to hashed `overflow-x: hidden`
// atoms across its root, content, and main slots. Stamping the flag lets
// table.css.ts switch those slots to `overflow-x: clip; overflow-y: visible`.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-table/library/src/components/TableCellLayout/useTableCellLayoutStyles.styles.ts#L16-L37
export const stampTruncate = <Component>(component: Component): Component =>
  wrapFluent(component, (props: PropCarrier) => ({
    ...props,
    ...(props.truncate === true ? { [winuiTruncateAttribute]: '' } : {}),
  }));

const stripAvatarImageClass = (className: string | undefined): string | undefined => {
  if (!className) return undefined;
  const filtered = className.split(/\s+/u).filter(token => token !== '' && token !== 'fui-Avatar__image').join(' ');
  return filtered === '' ? undefined : filtered;
};

const wrapAvatarImageRender = (
  callerClassName: string | undefined,
  callerRender: SlotRenderFunction<React.ComponentProps<'img'>> | undefined,
): SlotRenderFunction<React.ComponentProps<'img'>> =>
  (Component, slotProps) => {
    const { className, hidden, ...imgProps } = slotProps;
    const frameClassName = stripAvatarImageClass(className);
    const innerProps: React.ComponentProps<'img'> = {
      ...imgProps,
      ...(hidden !== undefined ? { hidden } : {}),
      className: callerClassName ? `fui-Avatar__image ${callerClassName}` : 'fui-Avatar__image',
    };
    return React.createElement(
      'span',
      {
        ...(frameClassName !== undefined ? { className: frameClassName } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        [winuiAvatarImageFrameAttribute]: '',
      },
      callerRender ? callerRender(Component, innerProps) : React.createElement(Component, innerProps),
    );
  };

// Fluent renders the initials slot behind `image` permanently and paints the
// initials palette onto `.fui-Avatar__image` itself, so pending images cover
// initials with a blank disc and loaded transparent images inherit the
// initials background. Track the loaded `src` and render the `<img>` inside a
// single-pass clipping frame so ./controls/avatar.css.ts keeps initials visible
// until the image loads, hides initials once loaded (matching WinUI
// PersonPicture's PhotoLoaded state), and composites loaded images over white
// before circular/square clipping so opaque dark photos never show a white
// anti-aliasing halo.
// https://github.com/microsoft/microsoft-ui-xaml/blob/0d7d03886d07d44985b3571c26426da85543365c/controls/dev/PersonPicture/PersonPicture.xaml#L45-L52
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-avatar/library/src/components/Avatar/useAvatarStyles.styles.ts#L570-L579
const useAvatarProps = (props: AvatarProps) => {
  const imageSlot = fluentSlot.resolveShorthand(props.image);
  const imageSrc = imageSlot && typeof imageSlot.src === 'string' && imageSlot.src !== '' ? imageSlot.src : undefined;
  const [loadedSrc, setLoadedSrc] = React.useState<string | undefined>(undefined);
  const imgRef = React.useRef<HTMLImageElement | null>(null);
  const mergedImageRef = useMergedRefs(imgRef, imageSlot?.ref);

  useIsomorphicLayoutEffect(() => {
    const img = imgRef.current;
    setLoadedSrc(
      imageSrc !== undefined && img && !img.hidden && img.complete && img.naturalWidth > 0
        ? imageSrc
        : undefined,
    );
  }, [imageSrc]);

  const imageLoaded = imageSrc !== undefined && loadedSrc === imageSrc;
  const callerRender = imageSlot && typeof imageSlot.children === 'function'
    ? (imageSlot.children as SlotRenderFunction<React.ComponentProps<'img'>>)
    : undefined;
  const imageProps = imageSrc === undefined || !imageSlot
    ? {}
    : {
        image: {
          ...imageSlot,
          children: wrapAvatarImageRender(imageSlot.className, callerRender),
          ref: mergedImageRef,
          onLoad: mergeCallbacks(imageSlot.onLoad, () => {
            setLoadedSrc(imageSrc);
          }),
          onError: mergeCallbacks(imageSlot.onError, () => {
            setLoadedSrc(current => (current === imageSrc ? undefined : current));
          }),
        },
      };

  return {
    ...props,
    ...imageProps,
    'data-winui-avatar-color': props.color ?? 'neutral',
    ...(imageLoaded ? { [winuiAvatarImageLoadedAttribute]: '' } : {}),
    style: { '--floway-person-picture-size': `${props.size ?? 32}px`, ...props.style },
  };
};

export const wrapAvatar = <Component>(component: Component): Component =>
  wrapFluent(component, useAvatarProps);

// WinUI ends the header row with the chevron, points it down when collapsed,
// and states 12 for the glyph where Fluent leads with it, points it right, and
// hands 20px artwork to a 12px box. Fluent only rotates a chevron it supplies
// itself, so with ours the turn belongs to ./controls/accordion.css.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L82-L85
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L280-L281
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-accordion/library/src/components/AccordionHeader/useAccordionHeader.tsx#L42-L50
export const wrapAccordionHeader = <Component>(component: Component): Component =>
  wrapFluent(component, (props: PropCarrier) => ({
    expandIconPosition: 'end',
    ...props,
    expandIcon: props.expandIcon === undefined ? { children: React.createElement(ChevronDown12Regular) } : props.expandIcon,
  }));

// The intent is stamped alongside because Fluent settles it in JavaScript.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-message-bar/library/src/components/MessageBar/useMessageBar.ts#L22
export const wrapMessageBar = <Component>(component: Component): Component =>
  wrapFluent(component, (props: IntentCarrier) => {
    const intent = props.intent ?? 'info';
    return {
      ...props,
      [winuiIntentAttribute]: intent,
      icon: props.icon === undefined ? severityMark(intent) : props.icon,
    };
  });

export const wrapCheckbox = <Component>(component: Component): Component =>
  wrapFluent(component, useCheckedProps);

// The table builds the selection cell's check box out of Fluent's own
// Checkbox rather than the wrapped one above, so the stamp reaches it through
// that slot -- through the same resolution, so a cell that leaves `checked`
// to the box cannot be stamped with a state the box has since left. Fluent
// merges the slot over its own `defaultProps: { checked: props.checked }`, so
// a slot that states its own `checked` outranks the cell's; the stamp reads
// the same order rather than overwriting it. The slot is left alone where the
// cell draws a radio or suppresses the box, because a slot object of our
// making would render a box the cell had not asked for.
// https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-table/library/src/components/TableSelectionCell/useTableSelectionCell.ts#L20-L36
export const wrapTableSelectionCell = <Component>(component: Component): Component =>
  wrapFluent(component, (props: PropCarrier) => {
    const drawsCheckbox = (props.type ?? 'checkbox') === 'checkbox' && props.checkboxIndicator !== null;
    const slotProps = resolveSlotProps(props.checkboxIndicator);
    const checked = (slotProps?.checked ?? props.checked) as CheckedState | undefined;
    const checkboxIndicator = useCheckedProps({ ...slotProps, ...(checked === undefined ? {} : { checked }) });

    return { ...props, ...(drawsCheckbox ? { checkboxIndicator } : {}) };
  });
