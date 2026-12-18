---
name: floway-plugin
description: Build, validate, and deploy Floway `.flwplg` upstream plugins with `@floway-dev/plugin-sdk`. Covers the factory module contract (`export default (__flowayImport) => ({ setup })`), whitelisted host modules, CSS/SVG/locale bundling, ABI compatibility checks, and live deployment via `/api/plugins`.
---

# Floway Plugin Development Skill

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

- Floway never maintains backwards-compatibility shims or legacy plugin adapters.
- When Floway bumps `HOST_CONTRACT_EPOCH` or changes exported symbol signatures in `HOST_COMPAT_TABLE`, plugin authors update and rebuild their `.flwplg` archive against the target Floway host.
- Every `.flwplg` manifest records exact per-symbol TypeScript ABI fingerprints (`hostCompat.server` and `hostCompat.web`) for every host symbol the plugin actually imports so the host can diagnose drift or missing symbols precisely.

## Factory Module Runtime Contract

Each compiled plugin side (`server/index.mjs`, `web/index.mjs`) is a single self-contained ES2022 module exporting a default factory function `export default (__flowayImport) => ({ setup })` with **zero residual static `import`, `export ... from`, or dynamic `import()` statements**:

```js
export default (__flowayImport) => {
  const { defineUpstreamControlPlaneRegistration } = __flowayImport('@floway-dev/upstream-control-plane');
  // ... bundled plugin code and private third-party dependencies ...
  return { setup(ctx) { ctx.registerUpstream(registration); } };
};
```

- **Server entry (`src/server/index.ts`)**: `export const setup = (ctx: UpstreamPluginContext<AnyUpstreamControlPlaneRegistration>): void => { ctx.registerUpstream(controlPlaneRegistration); };`.
- **Web entry (`src/web/index.tsx`)**: `export const setup = (ctx: UpstreamPluginContext<AnyUpstreamWebRegistration>): void => { ctx.registerUpstream(webRegistration); };`.
- **Web Standard APIs only**: plugins must never import `node:*`, `cloudflare:*`, `bun:*`, `deno:*`, or `workerd:*` builtins. Use `fetch`, `crypto`, `URL`, `TextEncoder`, `ReadableStream`, and whitelisted host modules.
- **Private third-party dependencies** (such as `uuid`, `oauth4webapi`, `@noble/hashes`, or `@fluentui/react-icons`) are bundled directly into the plugin side chunk using runtime-agnostic ESM conditions (`workerd`/`worker`/`browser` on server; `browser` on web).
- **Non-whitelisted host packages and subpaths** (`@floway-dev/*`, `react/*`, `react-dom/*`, `hono/*`, `zod/*`, `react-hook-form/*`, `@fluentui/react-components`, `react-router`, `i18next`) are rejected at build time.

## Whitelisted Host Modules

### Server (`HOST_SERVER_MODULE_SPECIFIERS`)
- `@floway-dev/gateway-repo`
- `@floway-dev/gateway-runtime`
- `@floway-dev/http`
- `@floway-dev/json-shared`
- `@floway-dev/pipeline`
- `@floway-dev/platform`
- `@floway-dev/pricing`
- `@floway-dev/protocols/anthropic-messages`
- `@floway-dev/protocols/common`
- `@floway-dev/protocols/decision`
- `@floway-dev/protocols/gemini-generate-content`
- `@floway-dev/protocols/openai-alpha-search`
- `@floway-dev/protocols/openai-audio`
- `@floway-dev/protocols/openai-chat-completions`
- `@floway-dev/protocols/openai-completions`
- `@floway-dev/protocols/openai-embeddings`
- `@floway-dev/protocols/openai-images`
- `@floway-dev/protocols/openai-responses`
- `@floway-dev/protocols/rerank`
- `@floway-dev/translate`
- `@floway-dev/translate/decision`
- `@floway-dev/translate/images`
- `@floway-dev/translate/lowering`
- `@floway-dev/translate/rerank`
- `@floway-dev/upstream`
- `@floway-dev/upstream-control-plane`
- `@floway-dev/upstream-shared`
- `hono`
- `hono/client`
- `zod`

### Web (`HOST_WEB_MODULE_SPECIFIERS`)
- `@floway-dev/pricing`
- `@floway-dev/upstream-shared`
- `@floway-dev/upstream-web`
- `@floway-dev/web-i18n`
- `@floway-dev/web-lib`
- `@floway-dev/web-ui`
- `@floway-dev/web-ui/markdown`
- `@floway-dev/web-winui`
- `hono/client`
- `react`
- `react/jsx-runtime`
- `react-dom`
- `react-hook-form`
- `zod`

## Web Styling, Icons, and Locales

- **CSS (`web/style.css`)**: generated automatically by UnoCSS (`presetWind3` + Floway's `@floway-dev/web-winui/unocss-config`) scanning only the plugin's own `.ts`/`.tsx`/`.js`/`.jsx` sources with `preflights: false` so host styles are never reset. Omitted from the archive when empty.
  - Use Floway's Fluent components through `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`.
  - The `font-mono` class is provided by `@floway-dev/web-winui`'s monospace stylesheet; UnoCSS skips emitting `.font-mono` rules so host typography stays consistent.
- **SVG icons**: `.svg` and `.svg?no-inline` imports in plugin web code are automatically inlined as `data:image/svg+xml;base64,...` data URIs, or you may provide `{ kind: 'component', Component }`.
- **Locales (`web/locales/<lang>.json`)**: author plain vendor locale objects in `src/web/locales/en.ts` and `src/web/locales/zh-Hans.ts` (matching the structure under `upstreamVendors.<kind>`). The builder evaluates each module and emits JSON into the archive.

## Project Configuration (`floway.plugin.ts`)

```ts
import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

export default defineFlowayPlugin({
  id: 'acme.my-upstream',
  name: 'Acme Upstream',
  version: '0.1.0',
  author: 'Acme Corp',
  // Keep very short (half a line to one line); rendered inline on the plugin card.
  description: 'OpenAI-compatible Acme upstream',
  contributions: {
    upstreams: [{ kind: 'acme-ai', displayName: 'Acme AI' }],
  },
  server: { entry: './src/server/index.ts' },
  web: {
    entry: './src/web/index.tsx',
    locales: {
      en: './src/web/locales/en.ts',
      'zh-Hans': './src/web/locales/zh-Hans.ts',
    },
  },
});
```

- Keep `description` very short (half a line to one single line, around 40–60 characters): Floway renders `version | author | description` inline on the plugin card's secondary line.

## CLI Workflow

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-upstream-plugin [--id acme.my-upstream] [--name "Acme Upstream"] [--version 0.1.0] [--kind acme-ai] [--display-name "Acme AI"] [--url http://127.0.0.1:8788] [--sdk-tarball <path|spec>] [--force]

# Build .flwplg archive from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Build one or all Floway built-in upstreams as .flwplg archives (inside the Floway repo)
floway-plugin build --builtin <vendor|all> [--out ./dist/plugins]

# Validate a .flwplg archive offline against the host ABI table (auto-discovers ./dist/*.flwplg when omitted)
floway-plugin check [./dist/acme.my-upstream-0.1.0.flwplg]

# Regenerate or verify gateway/plugins/shared/src/host-compat.generated.ts
floway-plugin generate-host-compat [--check] [--out <path>]
```

## Deploying to a Running Floway Server

Configure `.env` (never commit `.env`; keep `.env.example` committed):

```dotenv
FLOWAY_URL=http://127.0.0.1:8788
FLOWAY_ADMIN_KEY=your-admin-key
```

Admin plugin endpoints require direct admin authentication via the `x-floway-admin-key` header (or an admin dashboard session). Upload endpoints accept either raw `application/octet-stream` bytes or `multipart/form-data` with a `file` field:

```bash
source .env

# Dry-run validate an archive (pass ?existingPluginId=<id> when checking an upgrade)
curl -fsS -X POST "$FLOWAY_URL/api/plugins/validate" \
  -H "x-floway-admin-key: $FLOWAY_ADMIN_KEY" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @./dist/acme.my-upstream-0.1.0.flwplg

# Install a new plugin (returns 201 with PluginRuntimeReport)
curl -fsS -X POST "$FLOWAY_URL/api/plugins" \
  -H "x-floway-admin-key: $FLOWAY_ADMIN_KEY" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @./dist/acme.my-upstream-0.1.0.flwplg

# Upgrade an installed plugin in place (returns 200 with PluginRuntimeReport)
curl -fsS -X PUT "$FLOWAY_URL/api/plugins/acme.my-upstream" \
  -H "x-floway-admin-key: $FLOWAY_ADMIN_KEY" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @./dist/acme.my-upstream-0.2.0.flwplg
```

You can also list (`GET /api/plugins`), toggle (`PATCH /api/plugins/<id>` with `{"enabled":true|false}`), or uninstall (`DELETE /api/plugins/<id>`) with the same `x-floway-admin-key` header, or manage archives in the Floway admin dashboard's Plugins page. Verify the returned `PluginRuntimeReport` reports `status: "active"` and `diagnostics: []`.
