import { defineConfig, presetWind3 } from 'unocss';

import { flowayUnoConfigBase } from '@floway-dev/web-winui/unocss-config';

export default defineConfig({
  presets: [
    presetWind3(),
  ],
  ...flowayUnoConfigBase,
  shortcuts: {
    ...flowayUnoConfigBase.shortcuts,
    // A route's own content region. `min-w-0` alone lets the region shrink but
    // leaves its single column at `auto`, which grows to the widest child's
    // min-content — one long message bar then pushes the whole page past the
    // viewport. The explicit track floors that column at zero.
    'dashboard-page': 'grid gap-[18px] min-w-0 grid-cols-[minmax(0,1fr)]',
  },
  // The PostCSS integration reads these globs itself and never sees the module
  // graph, so a class only ships if a file here spells it out. It also applies
  // no source-level transformers: utilities must appear verbatim in the source,
  // not as variant groups.
  //
  // The `.css.ts` modules are excluded because their bodies are CSS text and
  // English prose, not class attributes. Extraction is substring-based, so a
  // word in a sentence there becomes a shipped rule -- "shrink-to-fit," in a
  // comment shipped as `.shrink-to-fit\,{flex-shrink:1}`.
  // `tinyglobby` (used by `@unocss/postcss`) normalizes files under `cwd`
  // (`web/app`) to `src/...`, so `../*/src/**` only scans sibling `web/*`
  // packages and never duplicates `web/app`. Never add `!../app/**`: relative
  // to `cwd` that normalizes to `**` and excludes all of `web/app/src`.
  content: {
    filesystem: [
      'src/**/*.{ts,tsx}',
      '../*/src/**/*.{ts,tsx}',
      '../../upstreams/*/web/src/**/*.{ts,tsx}',
      '!src/**/*.css.ts',
      '!../*/src/**/*.css.ts',
      '!../../upstreams/*/web/src/**/*.css.ts',
    ],
  },
});
