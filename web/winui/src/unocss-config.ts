// Shared Floway UnoCSS design-token configuration so every CSS build emits the
// same utility rules and enforces the same monospace blocklist.

export const flowayUnoConfigBase = {
  theme: {
    fontFamily: {
      sans: 'var(--fontFamilyBase)',
    },
    fontSize: {
      'fui-base200': 'var(--fontSizeBase200)',
      'fui-base300': 'var(--fontSizeBase300)',
      'fui-base400': 'var(--fontSizeBase400)',
      'fui-base500': 'var(--fontSizeBase500)',
      'fui-base600': 'var(--fontSizeBase600)',
    },
  },
  shortcuts: {
    'text-fui-fg1': 'text-[var(--colorNeutralForeground1)]',
    'text-fui-fg2': 'text-[var(--colorNeutralForeground2)]',
    'text-fui-fg3': 'text-[var(--colorNeutralForeground3)]',
    // The hyperlink foreground. Named here rather than left to the caller,
    // because a bare `<a>` with an undefined colour falls through to the user
    // agent's visited purple, which is what happened while this was missing.
    'text-fui-brand1': 'text-[var(--colorBrandForeground1)]',
    'bg-fui-bg1': 'bg-[var(--colorNeutralBackground1)]',
    'bg-fui-bg2': 'bg-[var(--colorNeutralBackground2)]',
    // The two strokes a hairline can be. `stroke1` is ControlStrokeColorDefault,
    // the outline of a control's own box; `divider` is DividerStrokeColorDefault,
    // the line drawn between two pieces of content. The dictionaries give them
    // the same value in light and part in dark (#ffffff12 against #ffffff15), so
    // a separator drawn with the control stroke only reads wrong in dark, which
    // is how every one of them here came to be the control stroke.
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L39-L49
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L50-L53
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L243-L253
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L254-L257
    'border-fui-stroke1': 'border-[var(--colorNeutralStroke1)]',
    'border-fui-divider': 'border-[var(--colorNeutralStroke3)]',
  },
  rules: [
    ['font-fui-regular', { 'font-weight': 'var(--fontWeightRegular)' }],
    ['font-fui-semibold', { 'font-weight': 'var(--fontWeightSemibold)' }],
    // Direct single-declaration rules instead of presetWind3's `--un-*` variable
    // composites so neither the app nor plugins require the 45-variable universal
    // `--un-*` preflight on `*, ::before, ::after, ::backdrop`.
    ['tabular-nums', { 'font-variant-numeric': 'tabular-nums' }],
    ['proportional-nums', { 'font-variant-numeric': 'proportional-nums' }],
    ['rotate-180', { transform: 'rotate(180deg)' }],
    // Inline-only ellipsis truncation: presetWind3's default `truncate` uses
    // two-axis `overflow: hidden`, which clips tall CJK glyphs, diacritics, and
    // descenders vertically (especially under `text-box-trim`). Pairing
    // `overflow-x: clip` with `overflow-y: visible` preserves vertical ink
    // without establishing a scroll container; zero-specificity
    // `:where(..., .truncate) { min-width: 0 }` in `winui/controls/text.css.ts`
    // keeps flex/grid shrinking intact while yielding to explicit `min-w-*`.
    ['truncate', {
      'overflow-x': 'clip',
      'overflow-y': 'visible',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    }],
  ] satisfies Array<[string, Record<string, string>]>,
  // `font-mono` belongs to web/winui's monospace stylesheet, not UnoCSS: it
  // scales 1px below the surrounding or stamped type-ramp step and reaches
  // nested form controls. Block arbitrary monospace font-family utilities too
  // so no utility can bypass the -1px rule.
  blocklist: ['font-mono', /^font-\[.*(?:mono|meslo|consolas|menlo|courier|sfmono)/i],
};
