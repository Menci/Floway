// MessageBar, restyled from Fluent 2 Web onto WinUI 3's InfoBar. An InfoBar has
// no hover, pressed, disabled or focus appearance, so every rule below is a rest
// rule; only the theme varies.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar.xaml#L16-L92
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L3-L61
//
// InfoBarCloseButtonStyle rebrushes the Button brushes onto the AppBarButton
// chromeless map, which Fluent's transparent appearance already carries once
// controls/button.css.ts has restated it, so this file only sizes the button.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/AppBarButton_themeresources.xaml#L5-L16
//
// Fluent merges the multiline layout and the resolved intent in JavaScript,
// writing nothing a selector could name. The multiline layout is reached
// structurally, through the `bottomReflowSpacer` slot Fluent renders only there;
// the four severities are reached through `data-winui-intent`, which the runtime
// chokepoint stamps — the same chokepoint that swaps in the filled glyph.
import { severityCss } from './severity';

export const messageBarCss = `
/* InfoBarMinHeight, and InfoBarContentRootPadding — the thickness 16,0,0,0, so
   leading only. The stroke is restated because InfoBar takes InfoBarBorderBrush
   from the card stroke family where Fluent's border reads the neutral control
   stroke; the two agree in light (rgba(0, 0, 0, 0.058824)) but not in dark
   (rgba(0, 0, 0, 0.098039) against rgba(255, 255, 255, 0.070588)).
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L66
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L75
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L20 */
.fui-MessageBar.fui-MessageBar {
  min-height: 48px;
  padding-inline-start: 16px;
  border-color: var(--winui-card-stroke-default);
  /* Without this, the grid item's automatic minimum size is the whole message
     on one line: the bar overflows its track, widens everything beside it, and
     Fluent's auto layout never observes a width small enough to reflow. */
  min-width: 0;
}

/* Fluent tints the brand ramp for its intents and strokes the bar to match; the
   InfoBar idiom replaces both, and the stroke stays the card stroke all four
   severities share. */
${severityCss({ card: '.fui-MessageBar', icon: '.fui-MessageBar__icon' })}

/* InfoBarPanelMargin, the thickness 0,0,16,0.

   The wrap is a departure: WinUI wraps both TextBlocks WrapWholeWords, which
   never splits a word, so a token longer than the line overflows the panel.
   These bars carry a server's own words -- URLs, ids, response bodies with no
   space in them -- and the panel is a grid item, so that overflow both hides
   the text and widens the track it sits in. 'anywhere' rather than
   'break-word': only 'anywhere' lowers the min-content contribution, which is
   what stops the widening.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L78
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar.xaml#L114
   https://drafts.csswg.org/css-text-4/#overflow-wrap-property */
.fui-MessageBarBody.fui-MessageBarBody {
  padding-inline-end: 16px;
  /* Matches WinUI's 14px top inset from InfoBarTitleHorizontalOrientationMargin
     and InfoBarTitleVerticalOrientationMargin: a 20px body line padded by 14px
     places its vertical center at 24px, aligning with both InfoBarIconMargin
     (16 + 16/2 = 24px) and the close button sized by InfoBarCloseButtonSize and
     InfoBarCloseButtonStyle (5 + 38/2 = 24px) across singleline
     (align-items: center) and multiline (align-items: start) layouts. Keeping a
     symmetric 14px bottom padding when text wraps is an intentional departure
     from WinUI's 18px InfoBarPanelVerticalOrientationPadding bottom value.
     https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L67
     https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L76-L77
     https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L80-L81
     https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L88-L95 */
  padding-block: 14px;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* The leading 12px of InfoBarMessageHorizontalOrientationMargin replaces the
   literal space Fluent emits from the ::after below — the two go together, or
   the margin lands on top of a gap that is still there. Body padding keeps the
   shared 14px top alignment for a short message without a second layout mode.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L81
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L83 */
.fui-MessageBarTitle.fui-MessageBarTitle {
  margin-inline-end: 12px;
}

.fui-MessageBarTitle.fui-MessageBarTitle::after {
  content: none;
}

/* InfoBarCloseButtonStyle's uniform 5px margin, transcribed as padding on the
   slot rather than on the button, where it would sit outside the grid area and
   stop contributing the 5 + 38 + 5 that gives the bar its height.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L88-L95 */
.fui-MessageBarActions__containerAction.fui-MessageBarActions__containerAction {
  align-self: start;
  padding: 5px;
}

/* https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L67 */
.fui-MessageBarActions__containerAction > .fui-Button.fui-Button {
  height: 38px;
  max-width: 38px;
  min-width: 38px;
}

/* https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L68 */
.fui-MessageBarActions__containerAction > .fui-Button > .fui-Button__icon.fui-Button__icon {
  font-size: 16px;
  height: 16px;
  width: 16px;
}

/* Fluent's multiline grid moves actions into a second row and injects an empty
   bottomReflowSpacer to stand in for bottom padding because Fluent's own
   MessageBarBody carries no vertical padding. Zeroing root top padding follows
   InfoBarContentRootPadding (16,0,0,0), and our body already supplies the 14px
   block padding, so the empty spacer margin is also zeroed. Keeping symmetric
   14px bottom margin on the action row and 14px body-to-action spacing is an
   intentional departure from WinUI's 18px InfoBarPanelVerticalOrientationPadding
   bottom value (#L80) and 12px action top margin (#L86).
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L75
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L80
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L86 */
.fui-MessageBar.fui-MessageBar:has(> .fui-MessageBar__bottomReflowSpacer) {
  padding-block-start: 0;
}

.fui-MessageBar:has(> .fui-MessageBar__bottomReflowSpacer) .fui-MessageBarActions.fui-MessageBarActions {
  margin-block: 0 14px;
}

.fui-MessageBar__bottomReflowSpacer.fui-MessageBar__bottomReflowSpacer {
  margin-block-end: 0;
}

/* Separate messages have the 4px gap of InfoBarMessageVerticalOrientationMargin.
   Wrapping is restored because Fluent's root defaults to nowrap.
   https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/InfoBar/InfoBar_themeresources.xaml#L84 */
.winui-message-items {
  display: grid;
  gap: 4px;
  white-space: normal;
}
`;
