# AGENTS.md — web/app

How to work in this package. The architecture is in the repo-root `AGENTS.md`,
and so are the working rules that apply to the whole repository — read its
Working Rules section first; this file adds only what is specific to the
dashboard.

The dominant failure here is a change made from a mental model of the code
rather than from observed reality, then declared done on partial evidence.

## Measure it in a running browser before saying it is fixed

Reading the source you just edited is not evidence about what renders; computed
style, measured geometry, and per-frame capture from a real engine are.

Confirm you are looking at an instance that contains your change — the right
worktree, the right branch, rebuilt if it needed rebuilding. Never hand over
something you have not opened yourself.

A development build is not a production build. React double-invokes effects in
development only, so any claim about timing, work done, or animation count must
be re-checked against a production build.

Measure the property that was named, in the state that was named. A box's
position is not the alignment of the text inside it, font metrics are not
rasterised ink, a replica is not the component, and a served status code is not
a working page. When measurements contradict what someone can plainly see, stop
measuring and read the pixels.

## UI delivery and critic gate

DOM assertions and console-error checks do not catch layout misalignment,
inconsistent control widths, post-load flashes, ungrounded WinUI anti-patterns,
or speculative UI additions. Every UI change must pass four checks before
stopping:

1. **Read the pixels**: Capture real screenshots from the running instance for
   every added or modified page, dialog, and state (including populated and
   empty states, desktop and wrapped narrow widths, and light/dark themes where
   color or elevation changed), and inspect every PNG with your image-reading
   tool. Verify that sibling controls in the same section share one aligned
   width, dialog internals share clean left/right columns on the 4px/8px grid,
   and no custom markup duplicates an existing `web/ui` primitive such as
   `SettingsCard` or `DialogShell`.
2. **No post-load flash or secondary loading**: Once a route has committed and
   rendered, the page must not flash a secondary loading screen
   (`ContentLoadingScreen` or spinner), flash an empty/placeholder input or
   section value before real data populates, or shift layout from a post-mount
   `useEffect` fetch. Preload required initial data before route commit (in
   `clientLoader`) or before committing an in-page state reveal (for example
   preloading a newly enabled section during the action's busy state), and
   verify zero secondary progressbar/empty-to-populated flashes in a running
   browser (via `MutationObserver` or per-frame observation across initial
   navigation and state toggles).
3. **UI change ledger**: Account for every added or modified visible element in
   `git diff`:
   - **Necessity**: Name the explicit user requirement or indispensable user
     flow step that requires the element. Elements added only by analogy (for
     example an extra icon beside a table username) are deleted.
   - **WinUI evidence**: Cite the Tier 1 (`microsoft-ui-xaml` /
     `CommunityToolkit/Windows`) or Tier 2 (Windows 11 Settings / PowerToys /
     `windows-dev-docs` / existing isomorphic Floway surface) precedent. If no
     precedent exists, label it `Floway custom` and get human confirmation.
4. **Independent read-only critic subagent**: Launch a read-only subagent with
   the user's original request, the UI `git diff`, the rendered PNG
   screenshots, and this file (`web/app/AGENTS.md`). The critic must:
   - Challenge **every added or modified UI element not explicitly requested by
     the user** with the explicit question: *"Does this element strictly need
     to exist?"* Any element without an airtight justification is removed.
   - Flag any WinUI anti-pattern or uncited departure (including multi-control
     `SettingsExpander` header clusters, `StatusBadge` pills in settings row
     descriptions, call-site pixel widths, and hand-built replicas of
     `SettingsCard`), as well as any post-mount `useEffect` fetch or secondary
     loading fallback that flashes empty or loading UI after route load.
   - Inspect the rendered screenshots directly for alignment, rhythm, clipping,
     and contrast defects. Resolve every valid finding before stopping.

## Ground visual and motion values in the right reference tier

Floway relies on two distinct WinUI reference tiers. Treating them as one
causes agents to invert Windows 11 Settings conventions and stock WinUI 3
defaults.

### Tier 1 — Control tokens, templates, and motion (`web/winui`, `web/ui` primitives)

Control geometry, theme brushes, elevation borders, focus rings, typography,
and motion curves come from upstream source code — never from memory or
eyeballing — with a permalink covering the exact value:

- `microsoft/microsoft-ui-xaml` (`188f602b27cdb47572b28c380e9c087b02e1ccee`):
  control templates, theme resources, state brushes, focus visuals, motion
  curves (`controls/dev/**`).
- `CommunityToolkit/Windows` (`c076d3dd722e43204ffbeb16057090f8498c8166`):
  `SettingsCard.xaml` and `SettingsExpander.xaml` (`components/SettingsControls/src/**`
  — 4px `SettingsCardSpacing`, 68px `MinHeight`, 16px padding, 44px trailing
  chevron gutter, 476px / 286px wrap thresholds).
- Installed `@fluentui/*` source when matching a Fluent slot or selector
  specificity.

### Tier 2 — Shell chrome and page layout (`web/app`, `web/ui` layout)

Floway's target shell and page design is **Windows 11 Settings (`SystemSettings.exe`)**,
which deliberately overrides several stock `microsoft-ui-xaml` `NavigationView`
defaults. Because `SystemSettings.exe` is closed-source and not every workspace
has a Windows 11 host, ground shell and page-layout work in the public online
references below plus the verified Windows 11 25H2 baseline table recorded here:

1. **Microsoft official Windows 11 design docs** (`MicrosoftDocs/windows-dev-docs`,
   pinned `9faccce8e799865138ad3d9833c2e553cefeebbc`, plain Markdown readable
   from any environment):
   - `hub/apps/design/app-settings/guidelines-for-app-settings.md` — immediate-apply
     lightweight settings, `1000-1100px` max width, `BodyStrong` section headers,
     `SettingsCard` / `SettingsExpander`.
   - `hub/apps/design/signature-experiences/geometry.md` — corner radius hierarchy
     (`OverlayCornerRadius` 8px for top-level containers/overlays,
     `ControlCornerRadius` 4px for persistent in-page controls and rows).
   - `hub/apps/design/signature-experiences/layering.md` and `materials.md` —
     frameless Mica canvas and card fill layering.
   - `hub/apps/design/layout/screen-sizes-and-breakpoints-for-responsive-design.md` —
     4px layout grid and responsive thresholds.
2. **Microsoft first-party open-source XAML references** — every repo below
   matches only a subset of Windows 11 Settings; follow what it matches and
   avoid copying its documented divergences:
   - `microsoft/PowerToys` (`166f1ea31c01e825ffdf6fc790072bd3e0107937`,
     `src/settings-ui/Settings.UI/SettingsXAML/Views/ShellPage.xaml` and
     `src/modules/cmdpal/Microsoft.CmdPal.UI/Settings/SettingsWindow.xaml`) —
     **closest single public shell reference**: transparent
     `NavigationViewContentBackground` and `BorderBrush`,
     `IsPaneToggleButtonVisible="False"` on desktop, 2-tier responsive collapse
     skipping automatic icon-rail mode (`CompactModeThresholdWidth == ExpandedModeThresholdWidth`),
     `BreadcrumbBar` `28px SemiBold` + `16px` chevron + `MaxWidth="1000"`,
     compact content inset (`16-20px`). *Diverges*: keeps 16px monochrome
     sidebar icons.
   - `CommunityToolkit/Windows` (`c076d3dd722e43204ffbeb16057090f8498c8166`,
     `components/SettingsControls/samples/SettingsPageExample.xaml`) — canonical
     `MaxWidth="1000"`, `SettingsCardSpacing="4"`, `SettingsSectionHeaderTextBlockStyle`
     (`1,30,0,6`), `44px` chevron gutter.
   - `microsoft/terminal` (`105bb39c99541ebe0e3a52ba4e8815b6d2bac2b9`,
     `src/cascadia/TerminalSettingsEditor/MainPage.xaml`) — matches frameless
     transparent `NavigationViewExpandedPaneBackground` / `NavigationViewContentBackground`,
     `NavigationViewContentGridBorderThickness="0"`, `BreadcrumbBar MaxWidth="1000"`.
     *Diverges*: keeps stock 3-tier pane toggle and 16px monochrome icons.
   - `microsoft/MIDI` (`d6b4a2f7176e3e31d542380e89f53109cd94d482`,
     `src/in-box/user-tools/midi-multitool/MainWindow.xaml`) — matches Windows
     11 Settings' 20px multi-color sidebar icons
     (`NavigationViewItemOnLeftIconBoxHeight="20"` with multi-color icons in
     light/dark). *Diverges*: keeps stock `IsPaneToggleButtonVisible="True"`
     and 3-tier breakpoints.
   - `microsoft/WinUI-Gallery` (`f4dc3eb367f4bcecac1793829d9a221e924e5bfb`,
     `WinUIGallery/Samples/Spacing/SpacingPage.xaml` and `Pages/SettingsPage.xaml`) —
     canonical for the 4px spacing grid and section header spacing.
     **Shell divergence warning**: WinUI Gallery uses stock `NavigationView`
     with a bordered white `ContentGrid` card, top-left hamburger button,
     automatic 48px compact icon rail, `MaxWidth="1064"`, and `36px` padding
     *inside* that framed box. Never copy its `36px` margin onto a frameless
     Mica canvas, where sidebar trailing padding and content leading inset add
     together visually.
   - `microsoft/devhome` (`d52734ce0e33a82af3313d24c3c2979c37b68bab`) — matches
     pinned `BreadcrumbBar` and flush-left empty/list states. *Diverges*: keeps
     stock `NavigationViewContentGridBorderThickness="1,1,0,0"`.
3. **Public live-tree and unmodified-screenshot Windows 11 `SystemSettings.exe` references** —
   useful for verifying closed-source `SystemSettings.exe` XAML element paths and
   unmodified pixel proportions without a Windows 11 host:
   - `ramensoftware/windows-11-settings-styling-guide` (`16addbe6852a7bcc1864b8933260bd0169862a46`) —
     community catalog of live `SystemSettings.exe` visual-tree target paths
     (`RootPage`, `CategoryPage`, `L2Page`, `UserProfileControl`, `EntityItem`,
     `SettingsListView`) plus unmodified baseline screenshots (for example
     `Themes/Densy/screenshot_before.png`). Read only the documented target paths
     and baseline screenshots; never copy theme override styles.
   - `ramensoftware/windhawk-mods` (`mods/hide-microsoft-account.wh.cpp`,
     `8029cbff698152ca2183ac58000b1b526e6ed63e`, and its companion screenshot
     `akilluminati47/hide-microsoft-account` `c96807bc51f30f902b725a790806f45c333f8f06`
     `screenshot.png`) — documents `SystemSettings.exe`'s live account identity
     elements (`TextBlock`, WinUI 2 `PersonPicture`, `UserImageGrid`,
     `ProfileImageEllipse`) across the sidebar card, Home, Accounts, and Your info
     pages, together with a 100%-DPI dark-mode Accounts header capture.
   - `git-ecosystem/git-credential-manager` (`bfddd8255306701382e1e232471073aff997d10b`,
     `docs/img/broker-msadisconnect-win11.png` and
     `docs/img/broker-manageaccounts-win11.png`) — official Microsoft-maintained
     150%-DPI light-mode captures of unmodified Windows 11 `Accounts > Your info`
     and `Accounts > Your accounts` pages showing header-to-card rhythm and
     typography hierarchy.

### Windows 11 Settings vs stock WinUI 3 anti-inversion table

Verified against Windows 11 25H2 (Build 26200) `Windows.UI.SettingsAppThreshold.pri`
(`RootPage.xbf`, `L2Page.xbf`, `CategoryPage.xbf`, `SettingsPageHost.xbf`,
`HeroUserControl.xbf`, `Templates2.xbf`, `AccountsPicturePageViewModel2.xbf`,
`Styles2.xbf`, `CardViewStyles.xbf`, `Colors.xbf`) and `SystemSettings.dll`.
Consult this table before proposing options or auditing shell UI so stock
`NavigationView` defaults are never presented as Windows 11 Settings (and
Windows 11 Settings traits are never mislabelled as Floway departures):

| Surface | Windows 11 Settings (25H2 Build 26200) | Stock WinUI 3 `NavigationView` | Floway decision |
|---|---|---|---|
| Content canvas | Frameless transparent Mica (`Background=#00FFFFFF`, `BorderThickness=0`) | Bordered rounded card (`ContentGrid` `BorderThickness=1,1,0,0`, `CornerRadius=8,0,0,0`) | Matches Windows 11 Settings |
| Desktop pane toggle & breakpoints | `OpenPaneLength=300`, `IsPaneToggleButtonVisible=False`, 2-tier jump at `800px` (`LeftMinimal` <-> `Left`, no automatic icon rail) | `OpenPaneLength=320`, top-left hamburger button, 3-tier `641 / 1008` with automatic 48px compact rail | 2-tier responsive (`900px` -> overlay drawer) + optional operator-triggered desktop collapse rail (`72px`) |
| Sidebar icons & item inset | 20px full-bleed multi-color icons (`IconBoxHeight=20`), pill left inset `16px` (`Margin=12,0,0,0` + `4px`), pill right `4px`, pill left -> icon ink `~10px`, pill left -> label `~44px`, row height `36px` | 16px monochrome glyphs tinted by foreground brush, `4px` pill margin on both sides | `24Color` cut (`~20px` painted ink) at `pl-8` + `gap-12` inside symmetric `16px` pane padding; Logo, section headers, and icon ink optically aligned at `x = 26px` |
| Middle gap & page margins | `~30px` total pill-to-card gap (`4px` pill right + `26px` L2 host margin; `28px` on L1/Header), `24px` right margin, `24px` bottom padding | `36px` / `56px` inside framed `ContentGrid` (`WinUI-Gallery`) | `16px` sidebar right + `16px` content left = `32px` total middle gap (both open and collapsed), `24px` right margin, `36px` scroll bottom |
| Single-column `MaxWidth` & alignment | `1000px` (`EntityItemPageTemplateWidthCap=1000`) on content and `BreadcrumbBar` header; centered past `1350px` | Unconstrained or `1064px` (`WinUI-Gallery`) | `1000px` on content and `PageHeader`, **left-aligned** (Floway product decision so header titles stay anchored across settings pages and full-width workspaces) |
| Corner radius hierarchy | Outer container cards (`CardView`, summary tiles) `8px`; settings rows & expanders `4px` (`OverlayCornerRadius` vs `ControlCornerRadius`) | Inline controls `4px`; no container card control | `Panel` (`.fui-Card`) `8px`; `SettingsCard` / `SettingsExpander` `4px` |
| Expander chevron & sub-rows | `44px` trailing `ChevronColumn` (`4px` gap + `32px` chevron + `8px` margin) on both header and child rows; iconless child rows align to header text | Same `44px` trailing padding in Community Toolkit `SettingsExpander` | `44px` trailing gutter (`4px` action margin + `32px` chevron + `8px` padding); iconless expanders drop the icon column indent |
| Accounts / Your info profile header | Frameless on Mica canvas (`HeroUserControl.xbf` `Margin="0,0,0,14"` + `VisualGrid Margin="0,12,16,12"` + `Templates2.xbf`): `92px` circular avatar (`UserAccountEllipseDimension=92`, `MaxHeight=96`) + `16px` gap + vertically centered 0-spacing plain-text stack (`18/24` Regular `PrimaryTextBrush` name with `UppercaseConverter`, `14/20` Regular `SecondaryTextBrush` email, `14/20` Regular `SecondaryTextBrush` `Administrator` with no icon) | No built-in account hero control | Matches Windows 11 Settings geometry (`92px` avatar, `16px` gap, `18/24` + `14/20` plain-text stack); omits the email line when unset and always renders the role line (`Administrator` / `Standard user`) |
| Narrow/mobile top bar | `AppTitleBar.MinHeight = 48px`, `SeparatorBrush = #00FFFFFF` (no bottom divider in light/dark) | Top bar with divider depending on app chrome | `48px` height, no bottom divider |

When presenting design options to the operator, label each option accurately by
its real source (**Windows 11 Settings**, **Stock WinUI 3 `NavigationView`**,
or **Floway custom**) and state why it belongs to that tier.

### Transcription, derivation, and departures

Transcribe the constraint, not the number. A value carries a kind — a bound on
painted ink, a floor a computed size may already exceed, a shorthand that cannot
be split across sides — and the digits without the kind are right in the
dictionary and wrong on screen. It also assumes a context: what it sits on, what
is behind it, what was already applied. State both where the value is declared.

Where a value follows from other values, derive it by formula. Keep every layout
gap and padding on the 4px / 8px grid unless an upstream formula dictates
otherwise (for example, `SettingsSectionHeader` `30px` top margin + `4px` stack
gap, or `SettingsCard` `2px` icon start margin). Align sidebar chrome by painted
optical ink, not raw SVG bounding boxes, when icons carry internal viewBox
margins.

A departure from the target tier belongs to the human and is recorded in their
words. A rationale you wrote for your own departure is not a decision, and a
comment claiming the faithful option was impossible is a claim to check — check
it and take the faithful option if it is there, rather than deleting either one
on suspicion.

When reproducing an existing design, work from the artifact and compare side by
side. Eyeballing produces something plausible that is wrong in every state you
did not verify.

## Fix at the layer that owns it

Values belong in the token or component layer, never at the call site. A local
override — a utility class, an inline size, a hand-tuned colour — treats a
systemic problem as a local one and guarantees the next site gets it wrong too.

Before writing markup, find the primitive that already exists, and use it for
the meaning its own documentation gives it rather than for how it happens to
look. The most common defect in this tree is a call site hand-building a slot
its component provides, which then also overrides the component's own type and
colour, so it drifts twice.

Know which way a rule propagates before you write it. Redefining a token reaches
everything below that reads it by name; setting a property directly stays local
but outranks the state rules meant to change it; a rule stated in shorthand
deletes what a call site set in longhand.

One fact usually reaches the screen through more than one outlet — the control's
own class and another component's slot, every cell of a state table, a rule
cancelled in one stylesheet and alive in its sibling. Fixing one outlet leaves
two places asserting opposite things about the same surface.

Removing a source removes the reason for its compensations: sweep for the
negative margins and hardcoded sizes that existed only to cancel it. And a
library default is not this app's default — where the library resolves a prop to
nothing, the app's value is stated once, at the wrapper.

## A frozen surface is defined by what it renders

Touching none of its files is not compliance: a flattened token or a global
reset reaches a frozen subtree without appearing in its diff. Give it an escape
whose selectors name none of it — a contract must not depend on happening to
miss.

## Match the component to what the thing is

A component carries meaning, not only pixels. A settings row says "a setting the
system remembered"; an operation says "you run this once". No amount of upstream
sourcing surfaces this — only asking what the surface *is*.

## A module is named for its job, not for its directory

A file under `components/<x>/` never repeats `<x>`: the directory already said
it, and a name that says it again spends itself on what the path already
carries. The suffix carries the job — `data.ts` talks to the network, `plot.ts`
builds a chart model — and the leading words distinguish it from its siblings.

## Surfaces with the same purpose share one implementation

Pages that do the same kind of thing are isomorphic — same structure, same
affordances, same states. A UI assembled in parallel diverges by default, so
divergence is a defect class rather than a cosmetic difference. Deliberate
exceptions are confirmed with the operator and recorded, never assumed.

## A platform default you replaced is banned everywhere

When this app takes over a browser or library behaviour, the original is gone
globally, not suppressed on the pages where it was noticed. Removing it in one
place and leaving it in another is worse than not removing it, because the
inconsistency is invisible until someone finds it by accident.

## A report is a sample, not the population

The characteristic defect here is the partial fix: one call site of five, light
mode only, resting state only. After the reported instance, sweep for the class
— every state, every theme, every call site.

This holds for copy as much as code. Terminal punctuation, dash forms and
capitalisation are app-wide invariants, so one wrong instance means a sweep.

## Delivered means rendered

A component nobody mounts and a translation key with no string behind it both
pass every check this package runs, and a missing key renders as itself, so the
failure reads as bad copy rather than as an error. Confirm the new thing
replaced what it was meant to replace instead of sitting beside it, and that
everything it names exists.

## Fail loudly

The defects here are overwhelmingly ordering and lifecycle problems — style
before content, hydration, detached observers, effects running twice — and a
fallback hides those and ships them. Prefer a crash or a failing assertion to a
silent default. Remove the instrumentation you added while digging.

A failed fetch is not an empty result. Rendering one as the other produces a
confident lie: a monitoring page of zeros, or an invitation to add your first
upstream shown to an operator whose server is down.

This app renders the whole document, so a hydration mismatch makes React discard
the prerendered tree and rebuild it, taking with it anything else attached to
the document. Recoverable-error handling therefore throws, and code that keeps a
node resident asserts that it is still connected rather than healing itself.

Never write an operator-visible failure path that can echo stored input back to
the screen.

## Comments are opt-in

Keep a comment only if deleting it would let a competent reader make a wrong
change: a researched constant with its reference, a non-obvious ordering or
cascade constraint, a decision the code cannot show, a deliberate departure in
one sentence. Delete restatement of the code, narration of a visible mechanism,
history, and anything defensive.

Never claim a conformance you did not verify. An uncited assertion about WinUI
or Fluent is worse than no comment, because the next reader builds on it. A
corroboration that later turned out to be false is deleted, not softened.

**A comment inside a `.css.ts` module must not contain a backtick.** Those files
hold their CSS in a template literal, so one backtick in a comment terminates
the literal and the whole file stops parsing — the failure is the module, not
the rule. Write property and prop names bare.

## Keep a working instance up

Review here happens by looking, continuously, so a dead dev server is a stalled
review loop. Serve a production build when the question is about shipped
behaviour, and point the instance at its gateway through the environment rather
than by editing checked-in config.
