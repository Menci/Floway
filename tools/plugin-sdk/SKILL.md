---
name: floway-plugin
description: Build, validate, update SDK versions, and deploy Floway `.flwplg` upstream plugins with `@floway-dev/plugin-sdk`. Covers the self-hosted SDK tarball workflow, factory module contract (`export default (__flowayImport) => ({ setup })`), whitelisted host modules, CSS/SVG/locale bundling, ABI compatibility checks, and live deployment via `/api/plugins`.
---

# Floway Plugin Development Skill

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

- Floway never maintains backwards-compatibility shims or legacy plugin adapters.
- When Floway bumps `HOST_CONTRACT_EPOCH` or changes exported symbol signatures in `HOST_COMPAT_TABLE`, plugin authors run `floway-plugin update-sdk`, adapt to any TypeScript/ABI diagnostics, rebuild, and upload the updated `.flwplg` archive.
- Every `.flwplg` manifest records exact per-symbol TypeScript ABI fingerprints (`hostCompat.server` and `hostCompat.web`) for every host symbol the plugin actually imports so both the CLI checker and the running Floway host diagnose drift or missing symbols precisely.

## Agent Workflow

When a user asks you to build a Floway plugin for a target Floway instance (`<FLOWAY_URL>`):

1. **Prepare the SDK first (no credentials required):**
   - If the current directory is empty, immediately fetch `<FLOWAY_URL>/api/plugins/sdk/meta.json`, download the tarball into `.floway/<filename>`, verify its SHA-256, and install `@floway-dev/plugin-sdk` + `typescript` in the current directory before asking the user any questions.
   - If the current directory already contains `floway.plugin.ts`, run `pnpm exec floway-plugin update-sdk --url <FLOWAY_URL>` first to sync with the target server.
   - Only ask which subdirectory name to create when the current directory contains unrelated files.
2. **Clarify what plugin to build:**
   - Once the SDK is installed (or if a subdirectory name is needed), ask concise questions about the plugin to build (target upstream/service, protocols, auth/config fields, model catalog mode, and plugin metadata) if the user has not already specified them. Do **not** ask for `FLOWAY_ADMIN_KEY` or deployment confirmation at this stage.
3. **Scaffold, implement, and verify locally:**
   - Run `pnpm exec floway-plugin init . --sdk-tarball "file:./.floway/<filename>" --force` and `pnpm install --ignore-scripts`, implement the server/web/locale files, write `FLOWAY_URL=<FLOWAY_URL>` to `.env` (leaving `FLOWAY_ADMIN_KEY=` empty), and verify `pnpm run typecheck`, `pnpm run build`, and `pnpm run check` all succeed with 0 errors.
4. **Offer deployment & handle credentials safely:**
   - Only after `floway-plugin check` passes, ask whether the user wants to install the built `.flwplg` archive onto `<FLOWAY_URL>`.
   - If they want to deploy via CLI, **prefer asking the user to write `FLOWAY_ADMIN_KEY` into `.env` themselves** (and tell you when ready to run `pnpm run upload:dry-run` / `pnpm run upload`) or upload the `.flwplg` file directly on the Floway Plugins page, rather than pasting the admin key into chat. Never echo, log, or commit `FLOWAY_ADMIN_KEY` or `.env`.

## Self-Hosted SDK Bootstrap

Floway does not publish `@floway-dev/plugin-sdk` to npm. Every Floway server hosts its own matching SDK bundle (types, CLI, templates, `SKILL.md`, and `host-compat.json`) publicly without authentication:

- `GET /api/plugins/sdk/meta.json` — version, commit, SHA-256, tarball filename, `hostContractEpoch`
- `GET /api/plugins/sdk/skill.md` — this skill guide for the running Floway version
- `GET /api/plugins/sdk/tarballs/<filename>` — self-contained `@floway-dev/plugin-sdk` `.tgz` tarball

Bootstrap a plugin workspace in the current directory against a running Floway instance:

```bash
export FLOWAY_URL="http://127.0.0.1:8788"
mkdir -p .floway

# 1. Fetch metadata and download the matching SDK tarball (public, no credentials needed)
TARBALL="$(curl -fsSL "$FLOWAY_URL/api/plugins/sdk/meta.json" | node -e "const m=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(m.filename)")"
curl -fsSL "$FLOWAY_URL/api/plugins/sdk/tarballs/$TARBALL" -o ".floway/$TARBALL"

# 2. Install the SDK tarball
pnpm init
pnpm add -D "file:./.floway/$TARBALL" typescript --ignore-scripts

# 3. Once plugin metadata is known, scaffold the workspace
pnpm exec floway-plugin init . --sdk-tarball "file:./.floway/$TARBALL" --force
pnpm install --ignore-scripts
```

Configure `.env` (never commit `.env`; keep `.env.example` committed). `FLOWAY_URL` is used by `update-sdk` and `upload`; `FLOWAY_ADMIN_KEY` is only required when uploading/managing plugins via `/api/plugins` (have the user fill it into `.env` locally):

```dotenv
FLOWAY_URL=http://127.0.0.1:8788
FLOWAY_ADMIN_KEY=
```

## Factory Module Runtime Contract

Each compiled plugin side (`server/index.mjs`, `web/index.mjs`) is a single self-contained ES2022 module exporting a default factory function `export default (__flowayImport) => ({ setup })` with **zero residual static `import`, `export ... from`, or dynamic `import()` statements**:

```js
export default (__flowayImport) => {
  const { defineUpstreamControlPlaneRegistration } = __flowayImport('@floway-dev/upstream-control-plane');
  // ... bundled plugin code and private third-party dependencies ...
  return { setup(ctx) { ctx.registerUpstream(registration); } };
};
```

- **Server entry (`src/server/index.ts`)**: `export const setup = (ctx: PluginContext<AnyUpstreamControlPlaneRegistration>): void => { ctx.registerUpstream(controlPlaneRegistration); };`.
- **Web entry (`src/web/index.tsx`)**: `export const setup = (ctx: PluginContext<AnyUpstreamWebRegistration>): void => { ctx.registerUpstream(webRegistration); };`.
- **Web Standard APIs only**: plugins must never import `node:*` or `cloudflare:*` builtins. Use `fetch`, `crypto`, `URL`, `TextEncoder`, `ReadableStream`, and whitelisted host modules.
- **Private third-party dependencies** (such as `uuid`, `oauth4webapi`, `@noble/hashes`, or `@fluentui/react-icons`) are bundled directly into the plugin side chunk using runtime-agnostic ESM conditions (`worker`, `browser`, `module`, `import`, `default`).
- **Non-whitelisted `@floway-dev/*` imports** are rejected at build time.
- **TypeScript config**: `tsconfig.json` extends `@floway-dev/plugin-sdk/tsconfig.json`, which maps every whitelisted host package to the emitted `.d.ts` declarations bundled inside the SDK tarball.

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

- **CSS (`web/style.css`)**: generated automatically by UnoCSS (`presetWind3` + Floway's `@floway-dev/web-winui/unocss-config`) scanning only the plugin's own `.ts`/`.tsx` sources with `preflights: false` so host styles are never reset.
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
floway-plugin init ./my-upstream-plugin [--id acme.my-upstream] [--name "Acme Upstream"] [--version 0.1.0] [--kind acme-ai] [--display-name "Acme AI"] [--sdk-tarball <spec>] [--force]

# Update @floway-dev/plugin-sdk from your running Floway server (.env: FLOWAY_URL, no auth required)
# Downloads + verifies SHA-256, updates package.json, runs pnpm install, syncs SKILL.md,
# prints breaking host ABI diff, and runs tsc --noEmit.
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]

# Build .flwplg archive from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Validate a .flwplg archive offline (syntax audit, ABI table, and sval dry-run)
floway-plugin check ./dist/acme.my-upstream-0.1.0.flwplg

# Dry-run validate or deploy to your running Floway server (.env: FLOWAY_URL + FLOWAY_ADMIN_KEY)
floway-plugin upload ./dist/acme.my-upstream-0.1.0.flwplg --dry-run
floway-plugin upload ./dist/acme.my-upstream-0.1.0.flwplg
floway-plugin upload ./dist/acme.my-upstream-0.2.0.flwplg --upgrade [--id acme.my-upstream]
```

## Updating When Floway Upgrades

1. Run `pnpm run update-sdk` (or `floway-plugin update-sdk`).
2. Review the printed host ABI diff (epoch bumps, removed packages/symbols, changed signatures) and any `tsc --noEmit` errors.
3. Update plugin code to match the refreshed `@floway-dev/*` declarations and `SKILL.md`.
4. Run `pnpm run typecheck && pnpm run build && pnpm run check`.
5. Run `pnpm run upload:dry-run` and `pnpm run upload:upgrade` (bumping `version` in `floway.plugin.ts` and `package.json`).

## Direct HTTP API Reference

Admin plugin endpoints require direct admin authentication via the `x-floway-admin-key` header (or an admin dashboard session). Upload endpoints accept either raw `application/octet-stream` bytes or `multipart/form-data` with a `file` field:

- `POST /api/plugins/validate` (`?existingPluginId=<id>` for upgrade dry-runs)
- `POST /api/plugins` — install a new plugin (returns `201` with `PluginRuntimeReport`)
- `PUT /api/plugins/<id>` — upgrade an installed plugin in place (returns `200` with `PluginRuntimeReport`)
- `GET /api/plugins` — list installed plugins and compatibility reports
- `PATCH /api/plugins/<id>` — toggle `{"enabled": true | false}`
- `DELETE /api/plugins/<id>` — uninstall an unused plugin (blocked with `409` while any upstream uses its `kind`)

Verify the returned `PluginRuntimeReport` reports `status: "active"` and `diagnostics: []`.
