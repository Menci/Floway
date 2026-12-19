import { isBuiltin } from 'node:module';
import { resolve } from 'node:path';

import { reactRouter } from '@react-router/dev/vite';
import MagicString from 'magic-string';
import { defineConfig, runnerImport, type Plugin } from 'vite';

import { assertLegacyCss, assertMonospaceCss, legacyCssBuild } from './css-compatibility.ts';
import { SUPPORTED_LANGUAGES as supportedLanguages, VITE_PROXIED_GATEWAY_PATHS } from '@floway-dev/gateway-contracts';

// Part of the app's CSS is authored in TypeScript, because its rules spend
// values the running app spends too: the WinUI layer under web/winui/src/winui
// interpolates the token names and motion durations that the same modules hand
// to Fluent, and the critical block interpolates the type stack the Fluent
// theme object is built from. Rendered straight into a `<style>` element that
// text never meets Vite's CSS pipeline -- it ships unminified, unhashed, and
// the larger of the two is re-sent in full with every HTML response.
//
// Each such module is therefore also reachable as a virtual `.css` module. The
// TypeScript is evaluated here and its string handed to Vite, which from that
// point treats it as an ordinary stylesheet: `?url` emits a hashed, minified,
// cacheable asset and yields its URL, `?inline` yields the minified text for a
// sheet that has to stay in the document.
//
// Vite performs the evaluation itself. `runnerImport` stands up a throwaway
// server environment, runs the module through the same resolver and transform
// pipeline the app is built with, and tears the environment down again, so
// there is no second toolchain to keep in agreement with this config and no
// registry that outlives the call:
// https://github.com/vitejs/vite/blob/v8.1.5/packages/vite/src/node/ssr/runnerImport.ts#L14-L48
// It is also what reports the files the module read. A virtual sheet has no
// imports of its own as far as the graph is concerned, so that list is the
// only thing connecting an edit deep in the graph to the id that has to be
// rebuilt. Nothing in these graphs may reach a module that expects a browser,
// since this runs in Node.
const virtualStylesheets = {
  'virtual:floway-critical.css': { exportName: 'criticalCss', module: './src/critical.css.ts' },
  'virtual:floway-winui.css': { exportName: 'winuiCss', module: './src/winui.css.ts' },
} as const;

const typescriptStylesheets = (): Plugin => {
  const specifierOf = (id: string) => (id.startsWith('\0') ? id.slice(1) : id).split('?', 1)[0]!;
  const sourceOf = (id: string): { exportName: string; module: string } | undefined =>
    virtualStylesheets[specifierOf(id) as keyof typeof virtualStylesheets];

  return {
    name: 'floway-typescript-stylesheets',
    resolveId(id) {
      // The resolved id keeps whatever query it arrived with, so `vite:css`
      // still sees `?inline` on an id that ends in `.css`.
      return sourceOf(id) ? `\0${id.startsWith('\0') ? id.slice(1) : id}` : undefined;
    },
    async load(id) {
      const source = sourceOf(id);
      if (!id.startsWith('\0') || !source) return;
      const entry = resolve(import.meta.dirname, source.module);
      const { module, dependencies } = await runnerImport<Record<string, string>>(entry);
      // `dependencies` names everything the run read except the entry itself,
      // so the entry is added separately. Registering them makes the dev
      // server re-run this load when any of them changes, and makes the build
      // watcher treat them as inputs.
      this.addWatchFile(entry);
      for (const file of dependencies) this.addWatchFile(file);
      return module[source.exportName]!;
    },
  };
};

// `monaco-editor/esm/vs/internal/common/workers.js` executes 74 bare
// side-effect imports of every editor contrib (including diff, multi-diff,
// inline-completions, semantic tokens, snippet controller, unicode highlighter,
// color picker, etc.) before exporting `createWebWorker`. `monaco-yaml` imports
// `createWebWorker` from `monaco-editor/esm/vs/editor/editor.api.js`, which
// reaches `workers.js` via `editor.worker.js` and drags ~1.18 MiB of unused
// editor contribs and 88 KiB of CSS into the bundle even when the app imports
// `editor.api` + curated contribs explicitly in `web/ui/src/monaco.ts`.
// https://github.com/microsoft/monaco-editor/blob/v0.58.0/out/monaco-editor/esm/vs/internal/common/workers.js
const MONACO_WORKERS_SUFFIX = '/monaco-editor/esm/vs/internal/common/workers.js';
const MONACO_BARE_CONTRIB_IMPORT_RE = /^import '\.\.\/\.\.\/[^']+';\r?\n/gm;

const monacoSlimWorkers = (): Plugin => ({
  name: 'floway-monaco-slim-workers',
  enforce: 'pre',
  transform(code, id) {
    const path = id.split('?', 1)[0]!.replaceAll('\\', '/');
    if (!path.endsWith(MONACO_WORKERS_SUFFIX)) return;
    const stripped = code.replace(MONACO_BARE_CONTRIB_IMPORT_RE, '');
    if (stripped === code) return;
    return { code: stripped, map: null };
  },
});

// Prism ships its language components as scripts that mutate a global `Prism`
// rather than as modules. Prepending the import supplies that required binding:
// https://github.com/PrismJS/prism/blob/76dde18a575831c91491895193f56081ac08b0c5/components/prism-json.js#L1-L27
const prismComponentsEsm = (): Plugin => ({
  name: 'prism-components-esm',
  enforce: 'pre',
  transform(code, id) {
    const path = id.split('?', 1)[0]!.replaceAll('\\', '/');
    if (!/\/prismjs\/components\/prism-(?!core\.js$)[^/]+\.js$/.test(path)) return;
    const transformed = new MagicString(code);
    transformed.prepend('import Prism from "prismjs/components/prism-core";\n');
    return {
      code: transformed.toString(),
      map: transformed.generateMap({ hires: true, includeContent: true, source: id }),
    };
  },
});

// The Worker runs at 8788 in `wrangler dev`. Vite proxies every path the Worker
// owns so the SPA can call relative URLs in both dev and prod. Anything not
// matched falls through to the Vite dev server, which serves the SPA itself.
//
// Both ends are overridable so a second checkout — another worktree, or a
// Node-target instance running beside the Worker one — can claim its own pair
// of ports without editing this file.
const wranglerOrigin = process.env.FLOWAY_DEV_GATEWAY_ORIGIN ?? 'http://127.0.0.1:8788';
const webPort = Number(process.env.FLOWAY_DEV_WEB_PORT ?? '5174');

// Restoring a position needs `mappings`, `sources` and `names`;
// `sourcesContent` is the original text, which nothing here reads. Measured
// over one build of this app: 42.53 MiB of maps, of which 34.16 MiB is
// `sourcesContent`, and the largest single map falls from 18.1 MiB to 1.3 MiB
// -- Workers Static Assets uploads every file under the client output
// directory and rejects any file over 25 MiB, so carrying the text is also
// what would eventually break the deploy. The cost is that devtools resolves a
// frame to a file and line it cannot then display.
// https://github.com/cloudflare/cloudflare-docs/blob/96f2d1edbca7d722c47e0f633f56a970750c48a0/src/content/docs/workers/platform/limits.mdx#L32-L35
const sourceMapOutput = {
  // The same id is written into the chunk and into its map, which is what lets
  // the runtime restore refuse a map built for a different revision of a chunk
  // whose content hash did not change -- a comment-only edit produces exactly
  // that pair.
  // https://github.com/rolldown/rolldown/blob/872b98ac7476eb7d5892a2913e4ba010d124c6ac/packages/rolldown/src/options/output-options.ts#L206-L215
  sourcemapDebugIds: true,
  // https://github.com/rolldown/rolldown/blob/872b98ac7476eb7d5892a2913e4ba010d124c6ac/packages/rolldown/src/options/output-options.ts#L266-L277
  sourcemapExcludeSources: true,
} as const;

// A Node builtin reaching the browser graph resolves, by default, to a stub
// that throws on first property access, behind a warning a passing build
// scrolls away. What it costs is not one broken import: a route module that
// throws while it evaluates is a route module React Router could not load, and
// the answer to that is `window.location.reload()` — so the page reloads, fails
// the same way, and reloads again, with nothing on screen to read.
// https://github.com/remix-run/react-router/blob/2edaca7a4f12a50cad002d55d84f73b0cdd462b6/packages/react-router/lib/dom/ssr/routeModules.ts#L280-L308
// The edge is almost never written in this app: it arrives through a workspace
// barrel that re-exports server-side transport, and the module graph is the
// only place it is visible. So the client environment refuses to resolve a
// builtin at all, and names the importer that pulled it in.
const browserSafeGraph = (): Plugin => ({
  name: 'floway-browser-safe-graph',
  enforce: 'pre',
  applyToEnvironment: environment => environment.name === 'client',
  resolveId(source, importer) {
    if (!isBuiltin(source)) return;
    throw new Error(
      `${importer ?? '<entry>'} imports the Node builtin "${source}", which cannot run in a browser. `
      + 'Reach the module you need through a browser-safe export instead.',
    );
  },
});

const browserBundleAssertions = (): Plugin => ({
  name: 'floway-browser-bundle-assertions',
  apply: 'build',
  enforce: 'post',
  applyToEnvironment: environment => environment.name === 'client',
  generateBundle(_, bundle) {
    const chunks = Object.values(bundle).filter(output => output.type === 'chunk');
    const moduleIds = (chunk: (typeof chunks)[number]) => Object.keys(chunk.modules).map(id => id.replaceAll('\\', '/'));
    const isApplicationBundle = chunks.some(chunk => moduleIds(chunk).some(id => id.endsWith('/src/entry.client.tsx')));
    if (!isApplicationBundle) throw new Error('The client build emitted no application entry module');

    const galleryChunks = chunks.filter(chunk =>
      moduleIds(chunk).some(id => id.endsWith('/src/routes/dashboard-winui-gallery.tsx')));
    if (galleryChunks.length > 0) {
      throw new Error(`The WinUI gallery reached the production build: ${galleryChunks.map(chunk => chunk.fileName).join(', ')}`);
    }

    const chunksByFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
    const shellChunks = new Set<(typeof chunks)[number]>();
    const addStaticImports = (chunk: (typeof chunks)[number]): void => {
      if (shellChunks.has(chunk)) return;
      shellChunks.add(chunk);
      for (const imported of chunk.imports) {
        const importedChunk = chunksByFile.get(imported);
        if (importedChunk) addStaticImports(importedChunk);
      }
    };
    for (const entry of chunks.filter(chunk => chunk.isEntry && !chunk.isDynamicEntry)) addStaticImports(entry);
    if (shellChunks.size === 0) throw new Error('The client build emitted no application entry chunk');

    const localeModule = /\/src\/(?:i18n\/)?locales\/([^/]+)\.ts$/u;
    const localeChunks = new Map<string, string>();
    for (const chunk of chunks) {
      const locales = [...new Set(moduleIds(chunk).flatMap(id => localeModule.exec(id)?.[1] ?? []))];
      if (locales.length > 1) {
        throw new Error(`${chunk.fileName} bundles several locales: ${locales.toSorted().join(', ')}`);
      }
      for (const locale of locales) {
        const existing = localeChunks.get(locale);
        if (existing) throw new Error(`${locale} is duplicated across ${existing} and ${chunk.fileName}`);
        localeChunks.set(locale, chunk.fileName);
      }
      if (shellChunks.has(chunk) && locales.length > 0) {
        throw new Error(`The application shell bundles translations: ${locales.join(', ')}`);
      }
    }
    const expectedLocales = [...supportedLanguages].toSorted();
    const actualLocales = [...localeChunks.keys()].toSorted();
    if (JSON.stringify(actualLocales) !== JSON.stringify(expectedLocales)) {
      throw new Error(`The client build must contain exactly ${expectedLocales.join(', ')} locale chunks; found ${actualLocales.join(', ')}`);
    }

    const monacoModule = /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?monaco-(?:editor|yaml)\//u;
    const monacoChunks = chunks.filter(chunk => moduleIds(chunk).some(id => monacoModule.test(id)));
    const preloadedMonaco = monacoChunks.filter(chunk => shellChunks.has(chunk));
    if (preloadedMonaco.length > 0) {
      throw new Error(`Monaco is preloaded by the application shell: ${preloadedMonaco.map(chunk => chunk.fileName).join(', ')}`);
    }
    if (monacoChunks.length === 0) throw new Error('The client build contains no lazy Monaco chunk');

    const bootForbiddenModules = [
      { label: 'charts', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?@fluentui\/react-charts\//u },
      { label: 'react-hook-form', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?react-hook-form\//u },
      { label: 'zod', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?zod\//u },
      { label: 'react-markdown', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?react-markdown\//u },
      { label: 'prismjs', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?prismjs\//u },
      { label: 'dashboard Fluent controls', pattern: /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?@fluentui\/react-(?:table|nav|drawer|dialog|menu|combobox|toast|accordion|color-picker|tag-picker)\//u },
    ];
    const bootPaths = new Map<string, string[]>();
    const recordBootPath = (chunk: (typeof chunks)[number], path: string[]): void => {
      if (bootPaths.has(chunk.fileName)) return;
      const nextPath = [...path, chunk.fileName];
      bootPaths.set(chunk.fileName, nextPath);
      for (const imported of chunk.imports) {
        const importedChunk = chunksByFile.get(imported);
        if (importedChunk) recordBootPath(importedChunk, nextPath);
      }
    };
    for (const chunk of chunks) {
      if (moduleIds(chunk).some(id => id.endsWith('/src/entry.client.tsx') || id.endsWith('/src/root.tsx') || id.endsWith('/src/routes/home.tsx'))) {
        recordBootPath(chunk, []);
      }
    }
    for (const { label, pattern } of bootForbiddenModules) {
      const leaked = chunks.filter(chunk => bootPaths.has(chunk.fileName) && moduleIds(chunk).some(id => pattern.test(id)));
      if (leaked.length > 0) {
        const details = leaked.map(chunk => {
          const path = bootPaths.get(chunk.fileName) ?? [chunk.fileName];
          return path.join(' -> ');
        }).join('; ');
        throw new Error(`${label} reached the application shell or login route: ${details}`);
      }
    }

    // React Router's `<Links />` synchronously unmounts route-scoped `<link
    // rel="stylesheet">` elements as soon as navigation commits, while
    // `usePageFrames` keeps the outgoing route mounted for its 150ms leave
    // animation. Dynamic `<Links />` entries also append after Griffel's runtime
    // `<style>` buckets, breaking the static-before-Griffel cascade order. Only
    // `root.tsx` may emit static route CSS (one unified root sheet); heavy
    // on-demand features (`monaco`, `overlayscrollbars`, `ui-text-editor`) keep
    // their stylesheets behind dynamic `import()` so Vite leaves them mounted.
    const collectStaticCss = (entryChunk: (typeof chunks)[number]): Map<string, string[]> => {
      const seen = new Set<string>();
      const cssPaths = new Map<string, string[]>();
      const walk = (chunk: (typeof chunks)[number], path: string[]): void => {
        if (seen.has(chunk.fileName)) return;
        seen.add(chunk.fileName);
        const nextPath = [...path, chunk.fileName];
        for (const cssFile of chunk.viteMetadata?.importedCss ?? []) {
          if (!cssPaths.has(cssFile)) cssPaths.set(cssFile, nextPath);
        }
        for (const imported of chunk.imports) {
          const importedChunk = chunksByFile.get(imported);
          if (importedChunk) walk(importedChunk, nextPath);
        }
      };
      walk(entryChunk, []);
      return cssPaths;
    };

    const rootChunks = chunks.filter(chunk => moduleIds(chunk).some(id => id.endsWith('/src/root.tsx')));
    if (rootChunks.length === 0) throw new Error('The client build emitted no root route chunk');
    const rootCss = new Set(rootChunks.flatMap(chunk => [...collectStaticCss(chunk).keys()]));
    if (rootCss.size !== 1) {
      throw new Error(`Expected root.tsx to emit exactly 1 unified stylesheet; found ${rootCss.size}: ${[...rootCss].join(', ')}`);
    }

    const nonRootRouteChunks = chunks.filter(chunk =>
      moduleIds(chunk).some(id => /\/src\/routes\/[^/]+\.tsx$/u.test(id)));
    if (nonRootRouteChunks.length === 0) throw new Error('The client build emitted no child route chunks');
    const routeCssViolations: string[] = [];
    for (const routeChunk of nonRootRouteChunks) {
      for (const [cssFile, path] of collectStaticCss(routeChunk)) {
        routeCssViolations.push(`${cssFile} via ${path.join(' -> ')}`);
      }
    }
    if (routeCssViolations.length > 0) {
      throw new Error(
        `Non-root routes statically import CSS, which React Router <Links /> unmounts during leave transitions: ${routeCssViolations.join('; ')}. `
        + 'Import application stylesheets from src/root.tsx, or place heavy feature CSS behind a dynamic import().',
      );
    }
  },
});

const browserCssCompatibility = (): Plugin => ({
  name: 'floway-browser-css-compatibility',
  apply: 'build',
  applyToEnvironment: environment => environment.name === 'client',
  async generateBundle(_, bundle) {
    for (const output of Object.values(bundle)) {
      if (output.type !== 'asset' || !output.fileName.endsWith('.css')) continue;
      const css = typeof output.source === 'string' ? output.source : new TextDecoder().decode(output.source);
      await assertLegacyCss(output.fileName, css);
      assertMonospaceCss(output.fileName, css);
    }
  },
});

export default defineConfig({
  build: legacyCssBuild,
  optimizeDeps: {
    // The language scripts web/ui/src/prism.ts registers, which the
    // prism-components-esm plugin below rewrites into modules. The dependency
    // optimizer does not run plugin transforms, so pre-bundling them -- which
    // the scanner would do on its own for a bare specifier -- would hand the
    // browser the untransformed script and leave it to find `Prism` on the
    // window. Excluding them keeps them on the plugin pipeline in dev, as they
    // already are in the build. The list mirrors that module's imports.
    exclude: [
      'prismjs/components/prism-markup',
      'prismjs/components/prism-css',
      'prismjs/components/prism-clike',
      'prismjs/components/prism-regex',
      'prismjs/components/prism-javascript',
      'prismjs/components/prism-bash',
      'prismjs/components/prism-json',
      'prismjs/components/prism-markdown',
      'prismjs/components/prism-powershell',
      'prismjs/components/prism-toml',
      'prismjs/components/prism-typescript',
    ],
  },
  plugins: [
    browserSafeGraph(),
    browserBundleAssertions(),
    browserCssCompatibility(),
    monacoSlimWorkers(),
    prismComponentsEsm(),
    typescriptStylesheets(),
    reactRouter(),
  ],
  // Fluent's ESM facade imports named exports from its provider packages,
  // whose `node` export condition points at CommonJS. Dev SSR must transform
  // the whole family together; externalizing the nested provider lets Node
  // select CommonJS and reject those named imports.
  // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-provider/package.json#L24-L30
  ssr: {
    noExternal: [/^@fluentui\//, /^@griffel\//, /^tabster(?:$|\/)/],
  },
  server: {
    port: webPort,
    proxy: Object.fromEntries(VITE_PROXIED_GATEWAY_PATHS.map(p => [p, { target: wranglerOrigin, changeOrigin: true }])),
  },
  // The build prerenders the root route by standing up a preview server and
  // connecting to `resolvedUrls.local[0]` over a real socket:
  // https://github.com/remix-run/react-router/blob/react-router%408.3.0/packages/react-router-dev/vite/plugins/prerender.ts#L546-L573
  // The bind address and that URL have to name the same interface. Left at the
  // default they do not, because Node resolves the name differently on its two
  // sides. Vite binds `localhost` on purpose, so the server follows whatever
  // the resolver picks (https://github.com/vitejs/vite/pull/8543), and `listen`
  // resolves it with no hints
  // (https://github.com/nodejs/node/blob/v22.23.2/lib/net.js#L2192-L2196),
  // which orders `::1` first per RFC 6724. `connect` forces AI_ADDRCONFIG
  // (https://github.com/nodejs/node/blob/v22.23.2/lib/net.js#L1376-L1380),
  // which drops every IPv6 candidate in the affected container configuration.
  // So the server listens on `::1` while
  // the fetch can only reach 127.0.0.1, and `resolvedUrls` names neither: Vite
  // builds it from the configured hostname rather than from the
  // `server.address()` it already holds. A GitHub runner resolves `localhost`
  // to IPv4 on both sides, which is why CI does not reproduce this.
  //
  // Pinning the literal takes name resolution out of the path, so the two sides
  // agree by construction rather than by agreeing on an answer. The reproduced
  // container environment has IPv4 loopback even with IPv6 disabled.
  //
  // Remove this once react-router requests prerenders from the bound address
  // rather than from `resolvedUrls`:
  // https://github.com/remix-run/react-router/pull/15325
  preview: {
    host: '127.0.0.1',
  },
  // A `?worker` import is bundled by its own rolldown pass, which the client
  // environment's output options do not reach.
  // https://github.com/vitejs/vite/blob/v8.1.5/packages/vite/src/node/plugins/worker.ts#L162-L232
  worker: {
    rolldownOptions: { output: sourceMapOutput },
  },
  environments: {
    client: {
      build: {
        ...legacyCssBuild,
        // The maps ship, and the chunks keep the trailing `sourceMappingURL`
        // comment that names them: the ErrorBoundary in src/root.tsx restores
        // its trace through web/lib/src/source-mapped-stack.ts, and the same
        // comment is what lets devtools resolve a frame on a live instance.
        sourcemap: true,
        rolldownOptions: {
          output: {
            ...sourceMapOutput,
            codeSplitting: {
              groups: [
                // Keep React's runtime in its own shell chunk so UI or app
                // edits never invalidate React's cache entry.
                {
                  name: 'react-runtime',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:react(?:-dom|-router)?@|scheduler@|react(?:-dom|-router)?[\\/]|scheduler[\\/])/,
                  priority: 50,
                },
                // Keep i18next / react-i18next together in one stable boot chunk.
                {
                  name: 'i18n-runtime',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:i18next|react-i18next|html-parse-stringify)(?:@|[\\/])/,
                  priority: 45,
                },
                // Boot + login Fluent primitives (Griffel, Tabster, provider,
                // spinner, button, card, input, field, label, text, message-bar,
                // link, tooltip, positioning, portal, motion, utilities, theme,
                // aria). Isolating this core keeps ~450 KiB of dashboard-only
                // Fluent packages off the login route.
                {
                  name: 'fluent-core',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:@griffel[+/]|tabster(?:@|[\\/])|@floating-ui[+/]|@fluentui[+/](?:react-(?:utilities|shared-contexts|theme|aria|jsx-runtime|tabster|provider|spinner|button|card|input|field|label|text|message-bar|link|tooltip|positioning|portal|motion(?:-components-preview)?)|tokens|keyboard-keys|priority-overflow))/,
                  priority: 40,
                },
                // Remaining Fluent v9 dashboard controls (tables, nav/overlay
                // drawers, dialogs, menus, popovers, combobox, toast, switch,
                // tabs, tag-picker, accordion, color-picker). Loaded only once
                // entering `/dashboard`.
                {
                  name: 'fluent-dashboard',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?@fluentui[+/](?!react-charts|chart-utilities|react-icons)/,
                  priority: 35,
                },
                // Charting stack (`@fluentui/react-charts` + d3). Stays off
                // the shell and login routes, verified by browserBundleAssertions.
                {
                  name: 'charts',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:@fluentui[+/](?:react-charts|chart-utilities)|d3-[^@/\\]+|internmap)/,
                  priority: 32,
                },
                // Markdown rendering stack (`react-markdown`, GFM parse-only
                // extensions, unified/mdast/hast/micromark, `remend`).
                {
                  name: 'markdown',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:react-markdown|remend|unified|remark-|rehype-|mdast-|hast-|micromark|unist-|vfile|bail|trough|property-information|comma-separated-tokens|space-separated-tokens|html-url-attributes|devlop|character-entities|decode-named-character-reference|trim-lines|zwitch|longest-streak|ccount|escape-string-regexp|markdown-table)/,
                  priority: 30,
                },
                // Prism core + grammars stay together in one feature chunk.
                {
                  name: 'prism',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?prismjs(?:@|[\\/])/,
                  priority: 28,
                },
                // Form runtime (`react-hook-form` + `@hookform`). Keeping `zod`
                // outside this group lets Rolldown keep the 63 `zod/v4/locales/*`
                // files (~290 KiB, referenced only via `import * as zod` in lazy
                // `host-modules`) out of form routes.
                {
                  name: 'forms',
                  test: /node_modules[\\/](?:\.pnpm[\\/])?(?:react-hook-form|@hookform[+/])/,
                  priority: 25,
                },
                // Pure leaf boot/runtime modules that never import the
                // `@floway-dev/web-ui` or `@floway-dev/web-winui` barrels
                // (whose `index.ts` namespaces are referenced by lazy
                // `host-modules`). Grouping only leaf modules avoids
                // Rolldown's recursive dependency walk pulling dashboard UI
                // into the boot shell while consolidating ~15 tiny boot files.
                {
                  name: 'boot-runtime',
                  test(id) {
                    const normalized = id.replaceAll('\\', '/');
                    if (/\/src\/(?:i18n\/)?locales\/[^/]+\.ts$/.test(normalized)) return false;
                    return (
                      /\/node_modules\/(?:\.pnpm\/)?(?:hono|zustand)(?:@|\/)/.test(normalized)
                      || /\/web\/app\/src\/(?:auth\/|api\/(?:auth|auth-fetch|client|site-settings)|stores\/(?:auth-store|site-settings-store)|i18n\/(?:index|resources|translation)|components\/(?:gradient-background|language-sync|logo|sidebar\/page-labels)|routes\/(?:guards|revalidation|dashboard-context|dashboard-route-handle))\./.test(normalized)
                      || /\/web\/i18n\/src\/(?!index\.ts$).+/.test(normalized)
                      || normalized.includes('/web/ui/src/layout.')
                      || normalized.includes('/web/winui/src/winui/empty-theme.')
                      || /\/web\/ui-text-editor\/src\/(?:core\/(?:preference|markers)|adapters\/i18next|mirror|markers)\./.test(normalized)
                    );
                  },
                  priority: 20,
                },
              ],
            },
          },
        },
      },
    },
  },
});
