import type { HTMLAttributes, ReactNode } from 'react';

import { fluentComponents } from '@floway-dev/web-winui';

const { Text, makeStyles, mergeClasses, shorthands } = fluentComponents;

// An always-open two-tier operation surface built from WinUI 3's card and
// expander surface vocabulary without a disclosure control: a backup or
// restore is a one-shot action, not a collapsible setting.
//
// Header geometry comes from SettingsCard (MinHeight 68, Padding 16,
// HeaderIconMargin 2,0,20,0, WrapThreshold 476, WrapNoIconThreshold 286), with
// the same 24px icon cut substitution ../ui/settings-card.tsx makes for
// Fluent's 24px icons. Attached sub-rows take DefaultSettingsExpanderItemStyle
// (MinHeight 52, 1px top card stroke, secondary card fill) and derive their
// leading indent by the same formula SettingsExpanderItemPadding uses
// (16 + 2 + 20 + 20 = 58 upstream -> 16 + 2 + 24 + 20 = 62 here), collapsing
// to the header padding when the header icon hides below 286px.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L11-L30
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L98-L111
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L16-L34
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L59
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L127
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L25-L26
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/CornerRadius_themeresources.xaml#L5

const HEADER_PADDING = '16px';
const ICON_MARGIN_START = '2px';
const ICON_MARGIN_END = '20px';
const ICON_SIZE = '24px';
const ICON_COLUMN = `calc(${ICON_MARGIN_START} + ${ICON_SIZE} + ${ICON_MARGIN_END})`;
const SUBROW_INDENT = `calc(${HEADER_PADDING} + ${ICON_MARGIN_START} + ${ICON_SIZE} + ${ICON_MARGIN_END})`;

const WRAPPED = '@container floway-operation-surface (width < 476px)';
const WRAPPED_WITH_ICON = '@container floway-operation-surface (286px <= width < 476px)';
const WRAPPED_NO_ICON = '@container floway-operation-surface (width < 286px)';

const useStyles = makeStyles({
  // Containment sits one level outside the bordered card so container queries
  // measure the full outer width and can style every region inside it.
  // https://drafts.csswg.org/css-contain-3/#size-container
  container: {
    containerName: 'floway-operation-surface',
    containerType: 'inline-size',
  },
  surface: {
    borderTopStyle: 'solid',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderTopWidth: '1px',
    borderRightWidth: '1px',
    borderBottomWidth: '1px',
    borderLeftWidth: '1px',
    ...shorthands.borderColor('var(--winui-card-stroke-default)'),
    borderRadius: 'var(--winui-control-corner-radius)',
    boxSizing: 'border-box',
    overflow: 'hidden',
  },
  header: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-card-background-fill-default)',
    boxSizing: 'border-box',
    color: 'var(--winui-text-fill-primary)',
    display: 'flex',
    minHeight: '68px',
    padding: HEADER_PADDING,
    [WRAPPED]: { flexWrap: 'wrap', rowGap: '8px' },
  },
  icon: {
    alignItems: 'center',
    display: 'flex',
    flexBasis: 'auto',
    flexGrow: 0,
    flexShrink: 0,
    fontSize: ICON_SIZE,
    justifyContent: 'center',
    marginInlineEnd: ICON_MARGIN_END,
    marginInlineStart: ICON_MARGIN_START,
    width: ICON_SIZE,
    '& svg': { height: ICON_SIZE, width: ICON_SIZE },
    [WRAPPED_NO_ICON]: { display: 'none' },
  },
  text: {
    display: 'grid',
    marginInlineEnd: 'auto',
    minWidth: 0,
    [WRAPPED]: { flexBasis: 'min-content', flexGrow: 1 },
  },
  // HeaderPanel's trailing 24px gap before an action control.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L409-L412
  textWithAction: {
    paddingInlineEnd: '24px',
    [WRAPPED]: { paddingInlineEnd: 0 },
  },
  description: {
    color: 'var(--winui-text-fill-secondary)',
  },
  action: {
    flexShrink: 0,
    [WRAPPED_NO_ICON]: { flexBasis: '100%' },
    [WRAPPED_WITH_ICON]: {
      flexBasis: `calc(100% - ${ICON_COLUMN})`,
      marginInlineStart: ICON_COLUMN,
    },
  },
  row: {
    alignContent: 'center',
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderTopColor: 'var(--winui-card-stroke-default)',
    borderTopStyle: 'solid',
    borderTopWidth: '1px',
    boxSizing: 'border-box',
    display: 'grid',
    minHeight: '52px',
    paddingBlock: '8px',
    paddingInlineEnd: HEADER_PADDING,
    paddingInlineStart: SUBROW_INDENT,
    transitionDuration: 'var(--winui-control-faster-animation-duration)',
    transitionProperty: 'background-color',
    transitionTimingFunction: 'var(--winui-control-fast-out-slow-in-easing)',
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0.01ms' },
    [WRAPPED_NO_ICON]: { paddingInlineStart: HEADER_PADDING },
  },
  accepting: {
    backgroundColor: 'var(--winui-subtle-fill-secondary)',
  },
  // An InfoBar seated flush inside the operation surface drops its own outer
  // radius and perimeter strokes so the card owns the outer edge while keeping
  // the 1px top divider. The doubled .fui-MessageBar selector outranks
  // ../../winui/controls/message-bar.css.ts without !important.
  banner: {
    '& > .fui-MessageBar.fui-MessageBar': {
      borderBottomWidth: 0,
      borderLeftWidth: 0,
      borderRadius: 0,
      borderRightWidth: 0,
      borderTopColor: 'var(--winui-card-stroke-default)',
      borderTopStyle: 'solid',
      borderTopWidth: '1px',
    },
  },
});

export type SurfaceDropHandlers = Pick<HTMLAttributes<HTMLDivElement>, 'onDragLeave' | 'onDragOver' | 'onDrop'>;

export function OperationSurface({ action, children, description, drop, icon, title }: {
  action?: ReactNode | undefined;
  children?: ReactNode | undefined;
  description?: string | undefined;
  drop?: SurfaceDropHandlers | undefined;
  icon: ReactNode;
  title: ReactNode;
}) {
  const styles = useStyles();
  return <div className={styles.container}>
    <div className={styles.surface} {...drop}>
      <div className={styles.header}>
        <span aria-hidden className={styles.icon}>{icon}</span>
        <span className={mergeClasses(styles.text, action !== undefined && styles.textWithAction)}>
          <Text block>{title}</Text>
          {description !== undefined && <Text block size={200} className={styles.description}>{description}</Text>}
        </span>
        {action !== undefined && <span className={styles.action}>{action}</span>}
      </div>
      {children}
    </div>
  </div>;
}

export function OperationSurfaceRow({ accepting = false, children, className }: {
  accepting?: boolean | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  const styles = useStyles();
  return <div className={mergeClasses(styles.row, accepting && styles.accepting, className)}>{children}</div>;
}

export function OperationSurfaceBanner({ children }: { children: ReactNode }) {
  const styles = useStyles();
  return <div className={styles.banner}>{children}</div>;
}
