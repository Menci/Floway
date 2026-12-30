import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { NavigateOptions } from 'react-router';

import { ExpanderRegion } from './expander-region';
import { Switch } from './fluent-form-controls';
import { useRouteAddress } from './route-link';
import { useTranslation } from './translation';
import { pageNavigation, prefersReducedMotion } from '@floway-dev/web-lib';
import { Text, makeStyles, mergeClasses, shorthands } from '@floway-dev/web-winui';

// Metrics transcribed from the Community Toolkit's SettingsCard and
// SettingsExpander, not microsoft-ui-xaml; brushes are resolved through the
// WinUI vocabulary this layer already carries. Forced colours are left to the
// user agent's own substitution, which reaches every brush the toolkit's
// HighContrast dictionary names except box-shadow.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L67-L112
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L52-L72
// https://drafts.csswg.org/css-color-adjust/#forced-colors-properties

// SettingsCardHeaderIconMargin 2,0,20,0. The wrapped control's inset is
// composed from the same measures rather than restated as their sum.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L106
const ICON_MARGIN_START = '2px';
const ICON_MARGIN_END = '20px';
const ICON_SIZE = '24px';
const ICON_COLUMN = `calc(${ICON_MARGIN_START} + ${ICON_SIZE} + ${ICON_MARGIN_END})`;

// A Griffel selector is rooted at the class it is written on, so a slot cannot
// reach backwards to ask whether an icon preceded it. The card asks instead and
// passes the answer down; the variable's absence is the no-icon case.
const ICON_MARKER = 'data-settings-card-icon';
const TRIGGER_MARKER = 'data-settings-card-trigger';
const ACTION_MARKER = 'data-settings-card-action';
const ICON_COLUMN_VAR = 'var(--floway-settings-icon-column, 0px)';

// Spread onto an inline trigger inside a clickable `SettingsCard`'s description
// slot (such as a metadata link) so pressing it drives the card's pressed state
// without coupling callers to the internal marker attribute name.
export const SETTINGS_CARD_TRIGGER_PROPS: Readonly<{ readonly [TRIGGER_MARKER]: '' }> = Object.freeze({
  [TRIGGER_MARKER]: '',
});

// Applies the settings row's canonical control width to compound custom action
// boxes (for example a field with a trailing hint) without hardcoding pixel
// widths at call sites.
export const SETTINGS_CONTROL_WIDTH_CLASS = '!w-[var(--floway-settings-control-width,var(--winui-combo-box-min-width))] max-w-full';

// Caps wide read-only action readouts (for example a copyable callback URI)
// to a responsive desktop bound inside a settings row, lifting the cap to full
// width once the row wraps.
export const SETTINGS_READOUT_MAX_WIDTH_CLASS = 'max-w-[var(--floway-settings-readout-max-width,100%)]';

// SettingsCardWrapThreshold 476 and SettingsCardWrapNoIconThreshold 286. The
// toolkit's ControlSizeTrigger activates on `MinWidth <= ActualWidth <
// MaxWidth`, so range syntax keeps the two states the disjoint pair the
// triggers make.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L110-L111
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L312-L345
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/Triggers/src/ControlSizeTrigger.cs#L174-L175
const WRAPPED = '@container floway-settings-row (width < 476px)';
const WRAPPED_WITH_ICON = '@container floway-settings-row (286px <= width < 476px)';
const WRAPPED_NO_ICON = '@container floway-settings-row (width < 286px)';

const useStyles = makeStyles({
  // Containment sits one level out of the row so the query measures the same
  // box the toolkit's trigger reads (this element carries no padding or
  // border), and so the wrapped state can style the row itself -- a container
  // query never styles its own container.
  // https://drafts.csswg.org/css-contain-3/#size-container
  row: {
    containerName: 'floway-settings-row',
    containerType: 'inline-size',
  },
  // MinHeight 68, Padding 16, ControlCornerRadius, a 1px card stroke. The
  // header and header icon inherit the row's foreground, which is what lets the
  // pressed state move both from one rule.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L20-L21
  //
  // The 24 before the trailing control is an inset on the text block rather
  // than a row gap: a gap would also land between the icon and the text, which
  // already states its own 20.
  card: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-card-background-fill-default)',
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
    color: 'var(--winui-text-fill-primary)',
    display: 'flex',
    minHeight: '68px',
    padding: '16px',
    // ContentSpacingStates opens SettingsCardVerticalHeaderContentSpacing once
    // the control is on its own line. Wrapping is stated inside the query
    // rather than at every width: a flex line breaks on what its items would
    // like to be, so an unconditional wrap would send the control down at any
    // width behind a long enough header.
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L109
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L388-L395
    [WRAPPED]: { flexWrap: 'wrap', rowGap: '8px' },
    // Wrapped, the control moves into the HEADER's column, so with the icon
    // still shown it is indented to where the header text starts.
    [WRAPPED_WITH_ICON]: {
      [`&:has(> [${ICON_MARKER}])`]: { '--floway-settings-icon-column': ICON_COLUMN },
    },
  },
  // Only a card that does something when clicked takes the pointer ramp. The
  // fill moves over the control's duration; the toolkit leaves the border
  // instant. WinUI sets that BrushTransition up only while
  // UISettings.AnimationsEnabled is on, which the web states as
  // prefers-reduced-motion.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L192-L194
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L206-L265
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/core/core/elements/panel.cpp#L68-L76
  interactive: {
    cursor: 'pointer',
    transitionDuration: 'var(--winui-control-faster-animation-duration)',
    transitionProperty: 'background-color',
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0.01ms' },
    [`&:hover:not(:has([${ACTION_MARKER}]:hover))`]: {
      backgroundColor: 'var(--winui-control-fill-secondary)',
      // ControlElevationBorderBrush is a gradient with one heavier edge, and
      // Griffel will not take the shorthand beside the longhands this rule
      // needs, so its two stops are named directly. The arrangement is restated
      // per theme because the light dictionary flips the gradient (ScaleY="-1")
      // and the dark one does not.
      // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L382-L390
      // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L186-L191
      borderTopColor: 'var(--winui-control-stroke-default)',
      borderRightColor: 'var(--winui-control-stroke-default)',
      borderBottomColor: 'var(--winui-control-stroke-secondary)',
      borderLeftColor: 'var(--winui-control-stroke-default)',
      '@media (prefers-color-scheme: dark)': {
        borderTopColor: 'var(--winui-control-stroke-secondary)',
        borderBottomColor: 'var(--winui-control-stroke-default)',
      },
    },
    // Pressed applies when pressing the card's own trigger (including an inline
    // metadata link inside the card), never when pressing an independent trailing
    // control inside the action slot. The pressed state drops Header and
    // HeaderIcon foreground to TextFillColorSecondaryBrush per SettingsCard.xaml.
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L252-L264
    [`&:has([${TRIGGER_MARKER}]:active)`]: {
      backgroundColor: 'var(--winui-control-fill-tertiary)',
      ...shorthands.borderColor('var(--winui-control-stroke-default)'),
      color: 'var(--winui-text-fill-secondary)',
    },
    // The system focus visual: a 2px FocusStrokeColorOuter ring with a 1px
    // FocusStrokeColorInner ring immediately inside it, around the border box
    // grown by FocusVisualMargin -3. The outline carries the outer ring and a
    // 1px spread shadow the inner one; forced colours drop the shadow and leave
    // a single repainted ring.
    //
    // SettingsCard states that -3 and the toolkit's keyed expander header
    // style, carrying no BasedOn, falls back to zero. Giving both rows the -3
    // is ours and nothing sources it.
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L138-L139
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L297
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToggleButton_themeresources.xaml#L193
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/components/FocusRect/FocusRectManager.cpp#L718
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/components/FocusRect/FocusRectManager.cpp#L441-L451
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/components/DependencyObject/DependencyProperty.cpp#L22-L25
    // https://drafts.csswg.org/css-color-adjust/#forced-colors-properties
    //
    // The row wears the ring for its own stretched overlay trigger, never when
    // focus sits inside an independent trailing action control.
    [`&:focus-visible, &:has(> [${TRIGGER_MARKER}]:focus-visible)`]: {
      boxShadow: '0 0 0 1px var(--winui-focus-stroke-inner)',
      outlineColor: 'var(--winui-focus-stroke-outer)',
      outlineOffset: '1px',
      outlineStyle: 'solid',
      outlineWidth: '2px',
    },
  },
  // HeaderPanel's own trailing margin of 24, which the wrapped states drop; the
  // auto margin stays because on an expander it holds the chevron against the
  // trailing edge.
  //
  // Wrapped, the header asks for its narrowest rather than its content width:
  // a flex line breaks on what its items would like to be, so a wide header was
  // sending the chevron down ahead of the control. Narrowest rather than zero,
  // because a zero-basis header on an icon-less row leaves the control the
  // whole line and wraps the header a word per line.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L200-L204
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L409-L412
  text: {
    display: 'grid',
    minWidth: 0,
    marginInlineEnd: 'auto',
    paddingInlineEnd: '24px',
    [WRAPPED]: { flexBasis: 'min-content', flexGrow: 1, paddingInlineEnd: 0 },
  },
  // SettingsCardHeaderIconMaxSize 20 with SettingsCardHeaderIconMargin 2,0,20,0.
  // The glyph inherits the row's foreground because the header icon presenter
  // is one of the two the pressed state repaints.
  //
  // The 20 bounds the layout box, not the ink -- a Viewbox scales its child by
  // DesiredSize -- and that read too small here, so the 24 cut is rendered at
  // 24: Fluent's 24 cut carries about 20 units of ink where its 20 cut carries
  // about 16. The substitution is ours and nothing sources it.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L103-L106
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L398-L402
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/core/core/elements/Viewbox.cpp#L266-L289
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/dxaml/xcp/core/core/elements/icon.cpp#L109-L126
  icon: {
    alignItems: 'center',
    display: 'flex',
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    fontSize: ICON_SIZE,
    justifyContent: 'center',
    '& svg': { height: ICON_SIZE, width: ICON_SIZE },
    marginInlineEnd: ICON_MARGIN_END,
    marginInlineStart: ICON_MARGIN_START,
    width: ICON_SIZE,
    // RightWrappedNoIcon collapses the holder outright, which is the same
    // display: none the toolkit's Visibility means.
    [WRAPPED_NO_ICON]: { display: 'none' },
  },
  // The header inherits the control content size; the description is the
  // caption step in the secondary fill the pressed state paints, so it holds
  // still while the header above it drops.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L424
  description: { color: 'var(--winui-text-fill-secondary)' },
  // Open, the header's bottom corners square off against the region below.
  // Opening changes nothing else: the header's Checked states repaint it in the
  // same brushes its unchecked ones do.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L420-L501
  // The row's click target is a stretched overlay (see expanderDisclosure), so a
  // clickable row must be the containing block for it. Without this the overlay
  // resolves against the nearest positioned ancestor above the card -- the page
  // itself -- and swallows every click on the page.
  clickable: { position: 'relative' },
  expanderHeader: {
    position: 'relative',
    backgroundColor: 'var(--winui-card-background-fill-default)',
    ...shorthands.borderColor('var(--winui-card-stroke-default)'),
    fontFamily: 'inherit',
    fontSize: 'inherit',
    paddingInlineEnd: '8px',
    textAlign: 'start',
    width: '100%',
  },
  // One shared control measure for trailing inputs, pickers, and selects in a
  // settings row so adjacent rows line up along one edge. Bare Dropdown and
  // Combobox controls read `--floway-select-min-width` as a min-width so long
  // option labels can grow past it; text inputs, tag pickers, and Field-wrapped
  // inputs, comboboxes, and tag pickers take `--floway-settings-control-width`
  // as a fixed width (capped at 100% so a narrow container never overflows).
  // The 200px measure departs from CommunityToolkit's 120px
  // SettingsCardContentMinWidth while preserving its aligned trailing control
  // column across both cards and expanders.
  //
  // Under WRAPPED, the action slot moves onto the row below at the icon column
  // and switches its control width to 100%; `order: 1` keeps an expander's
  // chevron on the header line.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L146-L170
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L313-L345
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L453-L458
  action: {
    '--floway-settings-control-width': '200px',
    '--floway-settings-readout-max-width': 'min(440px, 48cqi)',
    '--floway-select-min-width': 'var(--floway-settings-control-width)',
    // Trailing controls keep their natural width before the row wraps so long
    // header descriptions never crush buttons onto two lines.
    flexShrink: 0,
    // Above the disclosure's stretched target, so the control it holds keeps its
    // own clicks rather than opening the row.
    position: 'relative',
    zIndex: 1,
    '& > .fui-Button': {
      whiteSpace: 'nowrap',
    },
    '& .fui-Input': {
      maxWidth: '100%',
      width: 'var(--floway-settings-control-width)',
    },
    '& .fui-TagPickerControl': {
      boxSizing: 'border-box',
      maxWidth: '100%',
      width: 'var(--floway-settings-control-width)',
    },
    '& > .fui-Field:has(.fui-Input)': {
      maxWidth: '100%',
      width: 'var(--floway-settings-control-width)',
    },
    '& > .fui-Field:has(.fui-Input) .fui-Input': {
      width: '100%',
    },
    '& > .fui-Field:has(.fui-Combobox)': {
      maxWidth: '100%',
      width: 'var(--floway-settings-control-width)',
    },
    '& > .fui-Field:has(.fui-Combobox) .fui-Combobox': {
      width: '100%',
    },
    '& > .fui-Field:has(.fui-TagPickerControl)': {
      maxWidth: '100%',
      width: 'var(--floway-settings-control-width)',
    },
    '& > .fui-Field:has(.fui-TagPickerControl) .fui-TagPickerControl': {
      width: '100%',
    },
    [WRAPPED]: {
      '--floway-settings-control-width': '100%',
      '--floway-settings-readout-max-width': '100%',
      flexBasis: `calc(100% - ${ICON_COLUMN_VAR})`,
      flexShrink: 1,
      marginInlineStart: ICON_COLUMN_VAR,
      maxWidth: `calc(100% - ${ICON_COLUMN_VAR})`,
      minWidth: 0,
      order: 1,
      '& > .fui-Dropdown': { width: '100%' },
      '& > .fui-Combobox': { width: '100%' },
      '& > .fui-Field': { width: '100%' },
    },
  },
  // On clickable rows and expandable headers, read-only action text lets hover
  // and clicks pass straight through to the stretched disclosure underneath
  // while real controls retain their own pointer target.
  actionPassthrough: {
    pointerEvents: 'none',
    '& :is(a, button, input, select, textarea, [tabindex], [role="button"], [role="combobox"], [role="switch"], [role="checkbox"], .fui-Switch, .fui-Input, .fui-Dropdown, .fui-Combobox)': {
      pointerEvents: 'auto',
    },
  },
  expanderNoIcon: {
    '--floway-expander-item-start': '16px',
  },
  expanderAction: {
    // 4px separation ahead of the 32px chevron box + 8px trailing header padding
    // produces the 44px ChevronColumn gutter from CommunityToolkit and Windows 11 Settings.
    // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L17
    marginInlineEnd: '4px',
    [WRAPPED]: {
      // Reserve 8px beside `expanderHeader`'s 8px trailing padding so wrapped
      // header controls align to the 16px trailing inset of `SettingsCard` and
      // wrapped `SettingsExpanderItem`.
      flexBasis: `calc(100% - ${ICON_COLUMN_VAR} - 8px)`,
      marginInlineEnd: '8px',
      maxWidth: `calc(100% - ${ICON_COLUMN_VAR} - 8px)`,
    },
  },
  expanderHeaderOpen: { borderEndStartRadius: 0, borderEndEndRadius: 0 },
  // The disclosure paints nothing and lays out nothing: it carries the row's
  // click target, stretched over the row from behind, and takes its name from
  // the header the row already renders, so the action keeps its own place in
  // the flex line and its own clicks.
  expanderDisclosure: {
    appearance: 'none',
    // The row paints the ring; see the interactive style above.
    ':focus-visible': { outline: 'none' },
    background: 'none',
    ...shorthands.borderWidth(0),
    cursor: 'pointer',
    '&:disabled': { cursor: 'not-allowed' },
    inset: 0,
    margin: 0,
    padding: 0,
    position: 'absolute',
    textDecorationLine: 'none',
  },

  // The edge shared with the header above is suppressed rather than drawn twice.
  content: {
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderLeftStyle: 'solid',
    borderRightWidth: '1px',
    borderBottomWidth: '1px',
    borderLeftWidth: '1px',
    borderRightColor: 'var(--winui-card-stroke-default)',
    borderBottomColor: 'var(--winui-card-stroke-default)',
    borderLeftColor: 'var(--winui-card-stroke-default)',
    borderEndStartRadius: 'var(--winui-control-corner-radius)',
    borderEndEndRadius: 'var(--winui-control-corner-radius)',
    boxSizing: 'border-box',
    padding: '16px',
  },
  contentFlush: {
    overflow: 'hidden',
    padding: 0,
  },
  // DefaultSettingsExpanderItemStyle: MinHeight 52, top-only 1px border, corner
  // radius 0, and SettingsExpanderItemPadding 58,8,44,8. Our header icon slot
  // is 24px wide (4px wider than the toolkit's 20px icon box), so icon-bearing
  // expanders align item text to `16px + ICON_COLUMN` (62px) while icon-less
  // expanders override `--floway-expander-item-start` to `16px`. Trailing
  // controls align to `44px` (4px action gap + 32px chevron + 8px padding),
  // matching both CommunityToolkit and Windows 11 Settings' ChevronColumn.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L16-L34
  expanderItem: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderTopStyle: 'solid',
    borderTopWidth: '1px',
    borderTopColor: 'var(--winui-card-stroke-default)',
    boxSizing: 'border-box',
    color: 'var(--winui-text-fill-primary)',
    display: 'flex',
    minHeight: '52px',
    minWidth: 0,
    paddingBlock: '8px',
    paddingInlineEnd: '44px',
    paddingInlineStart: `var(--floway-expander-item-start, calc(16px + ${ICON_COLUMN}))`,
    '&:first-child': {
      borderTopWidth: 0,
    },
    [WRAPPED]: {
      flexWrap: 'wrap',
      paddingInlineEnd: '16px',
      rowGap: '8px',
    },
    [WRAPPED_NO_ICON]: {
      paddingInlineStart: '16px',
    },
  },
  // ActionIcon presenter in SettingsCard: 13x13 Viewbox with 14px leading gap,
  // staying at TextFillColorPrimary in Normal/PointerOver/Pressed.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L465-L473
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.cs#L71
  actionIcon: {
    alignItems: 'center',
    color: 'var(--winui-text-fill-primary)',
    display: 'flex',
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    height: '16px',
    justifyContent: 'center',
    marginInlineStart: '14px',
    pointerEvents: 'none',
    width: '16px',
  },
  // A 32px square holding a 16px glyph, with no margin of its own: the square
  // is what spaces the glyph. It states no pointer states because the whole
  // header row is the button. The glyph names the primary text fill rather than
  // inheriting the row's, since ExpanderChevronForeground and its pointer-over
  // and pressed counterparts are all that same fill.
  //
  // With `expanderHeader.paddingInlineEnd: 8px`, the 16px glyph sits 16px from
  // the card edge (center at 24px), matching both the toolkit's 8px trailing
  // margin and `SettingsCard`'s 16px-inset `actionIcon`.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L15
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml#L540-L574
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L99
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/Expander/Expander_themeresources.xaml#L15-L21
  chevron: {
    alignItems: 'center',
    color: 'var(--winui-text-fill-primary)',
    display: 'flex',
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    height: '32px',
    justifyContent: 'center',
    // The stretched disclosure beneath this decorative box owns the click.
    pointerEvents: 'none',
    width: '32px',
  },
  // The chevron's turn is the AnimatedIcon's own, not the region's: ten frames
  // of a 4.3333s 60fps composition either way, hence symmetric while the
  // Expander's open and close stay asymmetric.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/AnimatedIcon/AnimatedVisuals/AnimatedChevronUpDownSmallVisualSource.cpp#L104
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/AnimatedIcon/AnimatedVisuals/AnimatedChevronUpDownSmallVisualSource.cpp#L352
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/AnimatedIcon/AnimatedVisuals/AnimatedChevronUpDownSmallVisualSource.cpp#L428-L440
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/AnimatedIcon/AnimatedVisuals/AnimatedChevronUpDownSmallVisualSource.cpp#L789-L796
  chevronGlyph: {
    transitionDuration: '167ms',
    transitionProperty: 'rotate',
    transitionTimingFunction: 'cubic-bezier(0.167, 0.167, 0, 1)',
    // AnimatedIcon is gated on UISettings.AnimationsEnabled and displays the
    // final frame rather than playing it, which is what carries the state.
    // https://learn.microsoft.com/en-us/windows/apps/develop/ui/controls/animated-icon
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/AnimatedIcon/AnimatedIcon.cpp#L432-L444
    '@media (prefers-reduced-motion: reduce)': { transitionDuration: '0.01ms' },
  },
  chevronOpen: {
    rotate: '180deg',
    transitionDuration: 'var(--winui-expand-animation-duration)',
  },
  // A switch in a settings row reads its own state out BEFORE the track, which
  // is the reverse of the standalone ToggleSwitch template: SettingsCard pushes
  // an implicit style into its content scope that swaps the presenters into
  // column 0 and the track into column 2, and compacts the control to MinWidth
  // 0 / Height 36. The order is structural, so it survives the row wrapping.
  // The 12 is that retemplate's gap column, spent here on the wrapper because
  // the readout sits outside the Fluent control.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L140-L145
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L483-L492
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L985-L1053
  switchRow: {
    alignItems: 'center',
    columnGap: '12px',
    display: 'flex',
    flexShrink: 0,
    height: '36px',
    justifyContent: 'flex-end',
    minWidth: 0,
    whiteSpace: 'nowrap',
    // Wrapped, this row is the one control that was packing itself against the
    // trailing edge; a stretched box would have kept it there.
    [WRAPPED]: { justifyContent: 'flex-start' },
  },
  // In the retemplate the readout is the ToggleSwitch's own OnContent and
  // OffContent, painted TextFillColorDisabled with the track. Sitting outside
  // the Fluent control, it is out of reach of that styling and states the dim
  // itself.
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L715-L724
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToggleSwitch_themeresources.xaml#L7-L8
  readout: { flexShrink: 0, whiteSpace: 'nowrap' },
  readoutDisabled: { color: 'var(--winui-text-fill-disabled)' },
});

function CardText({ description, header, icon, iconClassName, id }: {
  description?: ReactNode | undefined;
  header: ReactNode;
  icon?: ReactNode | undefined;
  iconClassName?: string | undefined;
  id?: string | undefined;
}) {
  const styles = useStyles();
  return <>
    {icon !== undefined && <span aria-hidden className={mergeClasses(styles.icon, iconClassName)} {...{ [ICON_MARKER]: '' }}>{icon}</span>}
    <span className={styles.text}>
      <Text block id={id}>{header}</Text>
      {description !== undefined && (
        typeof description === 'string'
          ? <Text block size={200} className={styles.description}>{description}</Text>
          : <div className={mergeClasses('text-[12px] leading-[16px] min-w-0', styles.description)}>{description}</div>
      )}
    </span>
  </>;
}

function DefaultActionChevron() {
  return <svg fill="currentColor" height="13" viewBox="0 0 16 16" width="13">
    <path d="M5.65 3.15a.5.5 0 0 1 .7 0l4.5 4.5a.5.5 0 0 1 0 .7l-4.5 4.5a.5.5 0 0 1-.7-.7L9.79 8 5.65 3.85a.5.5 0 0 1 0-.7Z" />
  </svg>;
}

export function SettingsSwitch({ checked, disabled, label, onChange }: {
  checked: boolean;
  disabled?: boolean | undefined;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const styles = useStyles();
  const { t } = useTranslation();
  return <span className={styles.switchRow}>
    <Text className={mergeClasses(styles.readout, disabled === true && styles.readoutDisabled)}>{t(checked ? 'ui.on' : 'ui.off')}</Text>
    <Switch aria-label={label} checked={checked} disabled={disabled} onChange={(_, data) => onChange(data.checked)} />
  </span>;
}

function CardRouteTrigger({ ariaLabel, className, navigationOptions, onClick, to }: {
  ariaLabel?: string | undefined;
  className: string;
  navigationOptions: NavigateOptions;
  onClick?: (() => void) | undefined;
  to: string;
}) {
  const address = useRouteAddress(to, onClick, navigationOptions);
  return <a
    {...address}
    {...SETTINGS_CARD_TRIGGER_PROPS}
    aria-label={ariaLabel}
    className={className}
  />;
}

// SettingsCard's IsClickEnabled: the whole row becomes a button or anchor and
// an ActionIcon names where it goes (defaulting to ChevronRightMed \uE974, or
// omitted when actionIcon is null per IsActionIconVisible="False"). Trailing
// controls in `action` sit above the stretched overlay so interactive controls
// inside a clickable row keep their own clicks without activating the row.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.Properties.cs#L55-L80
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L459-L474
export function SettingsCard({
  action,
  actionIcon,
  ariaLabel,
  className,
  description,
  header,
  icon,
  iconClassName,
  navigationOptions = pageNavigation,
  onClick,
  to,
}: {
  action?: ReactNode | undefined;
  /** Trailing action glyph for clickable rows. Defaults to ChevronRightMed; pass `null` to hide (IsActionIconVisible=false). */
  actionIcon?: ReactNode | null | undefined;
  ariaLabel?: string | undefined;
  className?: string | undefined;
  description?: ReactNode | undefined;
  header: ReactNode;
  icon?: ReactNode | undefined;
  iconClassName?: string | undefined;
  navigationOptions?: NavigateOptions | undefined;
  /** Makes the row itself the control that runs this action. */
  onClick?: (() => void) | undefined;
  /** Makes the row a real anchor navigating to this route. */
  to?: string | undefined;
}) {
  const styles = useStyles();
  const isClickable = to !== undefined || onClick !== undefined;
  const resolvedLabel = ariaLabel ?? (typeof header === 'string' ? header : undefined);
  const showActionIcon = isClickable && actionIcon !== null;

  return <div className={mergeClasses(styles.row, className)}>
    <div className={mergeClasses(
      styles.card,
      isClickable && styles.interactive,
      isClickable && styles.clickable,
    )}>
      {to !== undefined
        ? <CardRouteTrigger ariaLabel={resolvedLabel} className={styles.expanderDisclosure} navigationOptions={navigationOptions} onClick={onClick} to={to} />
        : onClick !== undefined && <button
          {...SETTINGS_CARD_TRIGGER_PROPS}
          aria-label={resolvedLabel}
          className={styles.expanderDisclosure}
          onClick={onClick}
          type="button"
        />}
      <CardText description={description} header={header} icon={icon} iconClassName={iconClassName} />
      {action !== undefined && <span className={mergeClasses(styles.action, isClickable && styles.actionPassthrough)} {...{ [ACTION_MARKER]: '' }}>{action}</span>}
      {showActionIcon && <span aria-hidden className={styles.actionIcon}>
        {actionIcon ?? <DefaultActionChevron />}
      </span>}
    </div>
  </div>;
}

export function SettingsExpanderItem({ action, description, header, icon }: {
  action?: ReactNode | undefined;
  description?: ReactNode;
  header: ReactNode;
  icon?: ReactNode | undefined;
}) {
  const styles = useStyles();
  return <div className={styles.expanderItem}>
    <CardText description={description} header={header} icon={icon} />
    {action !== undefined && <span className={styles.action}>{action}</span>}
  </div>;
}

const SCROLL_REVEAL_BOTTOM_MARGIN = 24;
const SCROLL_REVEAL_TOP_MARGIN = 16;
// Safety cap slightly above `--winui-expand-animation-duration`
// (`EXPAND_ANIMATION_MS` in `../../winui/motion.ts`) when `transitionend` does
// not fire (for example in non-animated test environments or interrupted
// transitions).
const EXPAND_REVEAL_SAFETY_MS = 450;

const findVerticalScrollport = (element: Element): HTMLElement | null => {
  let node = element.parentElement;
  while (node !== null && node !== document.documentElement) {
    const style = window.getComputedStyle(node);
    const scrollableY = style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay';
    if (scrollableY && node.scrollHeight > node.clientHeight + 1) return node;
    // Never scroll the background document behind a fixed overlay such as DialogShell.
    if (style.position === 'fixed') return null;
    node = node.parentElement;
  }
  const root = document.scrollingElement;
  if (root instanceof HTMLElement && root.scrollHeight > root.clientHeight + 1) return root;
  return null;
};

const revealElementInScrollport = (
  element: Element,
  options: { behavior: 'auto' | 'smooth'; guardElement?: Element | null },
) => {
  const scrollport = findVerticalScrollport(element);
  if (scrollport === null) return;
  const isRoot = scrollport === document.scrollingElement;
  const portRect = isRoot
    ? { top: 0, bottom: window.innerHeight }
    : scrollport.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  const overflowBottom = rect.bottom + SCROLL_REVEAL_BOTTOM_MARGIN - portRect.bottom;
  if (overflowBottom <= 0.5) return;

  // Never push the anchor edge (the expander header while opening, or the
  // focused control inside an open expander) above the scrollport.
  const guardTop = options.guardElement?.getBoundingClientRect().top ?? rect.top;
  const maxScrollDown = Math.max(0, guardTop - SCROLL_REVEAL_TOP_MARGIN - portRect.top);
  const delta = Math.min(overflowBottom, maxScrollDown);
  if (delta <= 0.5) return;

  if (options.behavior === 'smooth') {
    scrollport.scrollBy({ top: delta, behavior: 'smooth' });
  } else {
    scrollport.scrollTop += delta;
  }
};

// The disclosure and the trailing control are independent: the switch can be
// thrown without opening the row and the row can be opened without touching the
// switch. In the toolkit that falls out of routed events, which the DOM does
// not do on its own.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml
export function SettingsExpander({
  action,
  children,
  contentFlush = false,
  defaultOpen = false,
  description,
  disclosureDisabled = false,
  expandable = true,
  header,
  icon,
  revealOn,
  toggledOn,
}: {
  action?: ReactNode | undefined;
  children: ReactNode;
  /** Render stacked `SettingsExpanderItem` rows flush against the border instead of inside the 16px body inset. */
  contentFlush?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  description?: ReactNode;
  /** Disable the disclosure while leaving a trailing action operable. */
  disclosureDisabled?: boolean | undefined;
  /**
   * When false, renders as a non-expandable `SettingsCard` row while keeping
   * the header `action` and collapsed `ExpanderRegion` mounted so switching
   * into an expandable option preserves control focus and runs the expand
   * transition smoothly.
   */
  expandable?: boolean | undefined;
  header: ReactNode;
  icon?: ReactNode | undefined;
  /**
   * Whether the region currently holds something that has to be seen -- such
   * as customizable controls or a validation message. Rising, it opens the
   * row. Falling, it does nothing: closing the row mid-correction would take
   * the editing surface off screen.
   */
  revealOn?: boolean | undefined;
  /**
   * The state of the switch in `action`, when there is one. It moves the
   * disclosure in both directions -- what the switch admits is what the region
   * configures -- while the row stays independently openable by hand.
   */
  toggledOn?: boolean | undefined;
}) {
  const styles = useStyles();
  const rowRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(() => expandable && defaultOpen);
  if (!expandable && open) {
    setOpen(false);
  }
  const [toggleWas, setToggleWas] = useState(toggledOn);
  if (toggledOn !== undefined && toggledOn !== toggleWas) {
    setToggleWas(toggledOn);
    setOpen(expandable && toggledOn);
  }
  const [revealWas, setRevealWas] = useState(revealOn);
  if (revealOn !== revealWas) {
    setRevealWas(revealOn);
    if (revealOn === true && expandable) setOpen(true);
  }
  const isOpen = expandable && open;

  const wasOpenRef = useRef(isOpen);
  const openingRevealRef = useRef(false);

  const handleExpanded = useCallback(() => {
    if (!openingRevealRef.current) return;
    revealElementInScrollport(rowRef.current!, { behavior: 'auto' });
    openingRevealRef.current = false;
  }, []);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      openingRevealRef.current = false;
      return;
    }
    const row = rowRef.current!;

    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    let lastHeight = row.getBoundingClientRect().height;
    let rafId: number | null = null;
    let timerId: number | null = null;
    let scrollportForAbort: HTMLElement | null = null;

    const stopOpeningReveal = () => {
      openingRevealRef.current = false;
    };

    if (justOpened) {
      openingRevealRef.current = true;
      scrollportForAbort = findVerticalScrollport(row);
      scrollportForAbort?.addEventListener('wheel', stopOpeningReveal, { passive: true, once: true });
      scrollportForAbort?.addEventListener('touchstart', stopOpeningReveal, { passive: true, once: true });
      rafId = window.requestAnimationFrame(() => {
        if (!openingRevealRef.current) return;
        revealElementInScrollport(row, { behavior: 'auto' });
      });
      timerId = window.setTimeout(() => {
        if (!openingRevealRef.current) return;
        revealElementInScrollport(row, { behavior: 'auto' });
        openingRevealRef.current = false;
      }, EXPAND_REVEAL_SAFETY_MS);
    }

    const observer = new ResizeObserver(() => {
      const nextHeight = row.getBoundingClientRect().height;
      const grew = nextHeight > lastHeight + 0.5;
      lastHeight = nextHeight;
      if (openingRevealRef.current) {
        // Track the expand transition frame-by-frame with instant scroll steps
        // so the viewport glides in sync with the WinUI easing curve rather than
        // fighting it.
        revealElementInScrollport(row, { behavior: 'auto' });
        return;
      }
      const active = document.activeElement;
      if (grew && active !== null && row.contains(active)) {
        revealElementInScrollport(row, {
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          guardElement: active,
        });
      }
    });
    observer.observe(row);

    return () => {
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearTimeout(timerId);
      scrollportForAbort?.removeEventListener('wheel', stopOpeningReveal);
      scrollportForAbort?.removeEventListener('touchstart', stopOpeningReveal);
      openingRevealRef.current = false;
    };
  }, [isOpen]);

  const contentId = useId();
  const headerId = useId();
  // The toolkit nests the trailing control inside the header's own click target,
  // which HTML forbids: a button may not contain a button, and the row's action
  // slot takes whatever the caller passes -- a switch is an input, a select is a
  // button. So the disclosure is its own element beside the action rather than
  // around it, and reaches the rest of the row through a stretched overlay,
  // which leaves the action a sibling that sits above it.
  // https://html.spec.whatwg.org/multipage/form-elements.html#the-button-element
  // https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsExpander/SettingsExpander.xaml
  return <div className={mergeClasses(styles.row, icon === undefined && styles.expanderNoIcon)} ref={rowRef}>
    <div className={mergeClasses(
      styles.card,
      expandable && !disclosureDisabled && styles.interactive,
      expandable && styles.expanderHeader,
      isOpen && styles.expanderHeaderOpen,
    )}>
      {expandable && <button
        {...SETTINGS_CARD_TRIGGER_PROPS}
        aria-controls={contentId}
        aria-expanded={isOpen}
        aria-labelledby={headerId}
        className={styles.expanderDisclosure}
        disabled={disclosureDisabled}
        onClick={() => setOpen(value => !value)}
        type="button"
      />}
      <CardText description={description} header={header} icon={icon} id={headerId} />
      {action !== undefined && <span className={mergeClasses(styles.action, expandable && styles.expanderAction, expandable && styles.actionPassthrough)} {...{ [ACTION_MARKER]: '' }}>{action}</span>}
      {expandable && <span aria-hidden className={styles.chevron}>
        <svg className={mergeClasses(styles.chevronGlyph, isOpen && styles.chevronOpen)} width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
          <path d="M3.15 5.65c.2-.2.5-.2.7 0L8 9.79l4.15-4.14a.5.5 0 0 1 .7.7l-4.5 4.5a.5.5 0 0 1-.7 0l-4.5-4.5a.5.5 0 0 1 0-.7Z" />
        </svg>
      </span>}
    </div>
    <ExpanderRegion onExpanded={handleExpanded} open={isOpen}>
      {expandable && (
        <div
          aria-labelledby={headerId}
          className={mergeClasses(styles.content, contentFlush && styles.contentFlush)}
          id={contentId}
          onFocusCapture={event => {
            revealElementInScrollport(event.target, {
              behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            });
          }}
          role="group"
        >
          {children}
        </div>
      )}
    </ExpanderRegion>
  </div>;
}
