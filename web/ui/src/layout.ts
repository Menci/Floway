// WinUI states this gap as `0`
// (https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L409-L450),
// but only where every line carries its own full leading. Our `line-height` is
// tight, so the 4px stands in for that leading.
export const TIGHT_STACK_CLASS = 'grid gap-1';

// WinUI's `PART_ContentPresenter` states no spacing or breakpoint, so the 900px
// is ours, and each caller states its own gap.
export const HEADER_ROW_CLASS = 'flex items-center justify-between min-w-0 max-[900px]:flex-col max-[900px]:items-stretch';

// A heading stacked above the content it names takes SettingsCard's own
// header-to-content spacing, the one WinUI resource that states this distance:
// `SettingsCardVerticalHeaderContentSpacing` = 8, applied as the root grid's
// `RowSpacing` once the card wraps its content under its header.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/src/SettingsCard/SettingsCard.xaml#L109
// and #L388-L393
export const SECTION_STACK_CLASS = 'grid gap-2';

// A panel stacks a heading over the body it introduces inside its own inset,
// which is the relationship WinUI states as `ContentDialogTitleMargin`'s 12px
// bottom — the only resource giving that distance on a padded surface rather
// than on a row. Peer blocks in the same panel take the same step, so a panel
// with no heading reads on the same rhythm.
// https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ContentDialog_themeresources.xaml#L17
// `!` because Griffel's `Card` sheet is injected after the utility sheet.
export const PANEL_STACK_CLASS = '!grid !gap-3';

// 680 because that is where `--floway-page-inset` and `--floway-panel-inset`
// already step down, so columns collapse as the space around them narrows.
export const TWO_COLUMN_FORM_CLASS = 'grid grid-cols-2 max-[680px]:grid-cols-1';

// Reads the page inset rather than stating a number, so the 680px step-down
// comes with the token and a shell needs no breakpoint of its own.
export const PANE_GAP_CLASS = 'gap-[var(--floway-page-inset)]';

// A band pinned over scrolling content inside a card, or a card pinned over the
// page, paints what a card at rest already shows: the card's translucent fill
// over the solid base the page stands on. The card fill alone would let the
// rows scrolling beneath read through. `!` because the filled card's fill is
// set from a doubled class in ../../winui/controls/card.css.ts.
export const PINNED_CARD_FILL_CLASS = '![background:linear-gradient(var(--winui-card-background-fill-default),var(--winui-card-background-fill-default)),var(--winui-solid-background-fill-base)]';

// A box that fills its scrollport and carries the inset of what it holds.
// `height: 100%` alone is enough only while the content fits: anything with a
// floor of its own -- a pane that stops shrinking, a control that cannot get
// shorter -- overflows a box whose height is already settled, and the overflow
// escapes past the padding edge, so the trailing inset is not in the scrollable
// overflow and cannot be scrolled to. `min-height: max-content` lets the box
// grow to what it could not fit, which puts that inset back.
export const SCROLLPORT_FILL_CLASS = 'h-full min-h-max';

// 34px is the control-row height every field takes from
// ../../winui/controls/text-input.css.ts, and ../../winui/controls/choice.css.ts
// and ../../winui/controls/switch.css.ts follow it. Fluent's Button derives 33
// from its padding and line box and its icon-only square steps 24, 32 and 40, so
// nothing Fluent offers meets that row: a button or a toolbar standing in one
// states the height here rather than at the call site.
export const CONTROL_ROW_CLASS = '!min-h-[34px]';
export const CONTROL_ROW_ICON_CLASS = '!min-h-[34px] !min-w-[34px] !max-w-[34px]';

// A list of labelled checkbox rows. Each row already stands 34px tall from
// ../../winui/controls/choice.css.ts, so the rows step at the 4px
// TIGHT_STACK_CLASS states rather than at a field-to-field distance, and a
// second column keeps the 8px of the form grid the list sits in.
export const CHECKBOX_LIST_CLASS = 'gap-x-2 gap-y-1';

// Single-column settings cap: 1000px matches Community Toolkit's SettingsPage
// example, PowerToys, Windows Terminal Settings, and Windows 11 Settings'
// EntityItemPageTemplateWidthCap. Floway keeps single-column pages left-aligned
// rather than centering on ultra-wide viewports so PageHeader titles stay
// anchored when switching between settings pages and full-width workspaces.
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/samples/SettingsPageExample.xaml#L29-L31
// https://github.com/microsoft/PowerToys/blob/166f1ea31c01e825ffdf6fc790072bd3e0107937/src/modules/cmdpal/Microsoft.CmdPal.UI/Settings/SettingsWindow.xaml#L228
// https://github.com/microsoft/terminal/blob/105bb39c99541ebe0e3a52ba4e8815b6d2bac2b9/src/cascadia/TerminalSettingsEditor/MainPage.xaml#L84
export const SETTINGS_COLUMN_MAX_WIDTH_CLASS = 'max-w-[1000px]';

// WinUI Gallery's settings page, transcribed: a 4px card spacing and a
// BodyStrong section heading whose 30px above / 6px below is what separates one
// group of cards from the next.
// https://github.com/microsoft/WinUI-Gallery/blob/f4dc3eb367f4bcecac1793829d9a221e924e5bfb/WinUIGallery/Pages/SettingsPage.xaml#L9-L21
// https://github.com/CommunityToolkit/Windows/blob/c076d3dd722e43204ffbeb16057090f8498c8166/components/SettingsControls/samples/SettingsPageExample.xaml#L14-L24
export const SETTINGS_PAGE_CLASS = 'grid gap-1 min-w-0';
// A section heading inside SETTINGS_PAGE_CLASS; the margins are its own so the
// grid gap above it stays the card-to-card step.
export const SETTINGS_SECTION_HEADER_CLASS = 'mt-[30px] mb-[6px] px-px first:mt-0';
