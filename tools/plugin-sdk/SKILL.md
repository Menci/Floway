---
name: floway-plugin
description: Build, validate, and deploy Floway `.flwplg` upstream plugins with `@floway-dev/plugin-sdk`. Covers the B2-factory runtime contract, whitelisted host modules, CSS/SVG/locale bundling, ABI compatibility checks, and live deployment via `.env`.
---

# Floway Plugin Development Skill

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

- Floway never maintains backwards-compatibility shims or legacy plugin adapters.
- When Floway bumps `HOST_CONTRACT_EPOCH` or changes exported symbol signatures in `HOST_COMPAT_TABLE`, plugin authors update and rebuild their `.flwplg` archive against the target Floway host.
- Every `.flwplg` manifest records exact per-symbol TypeScript ABI fingerprints (`hostCompat.server` and `hostCompat.web`) for every host symbol the plugin actually imports so the host can diagnose drift or missing symbols precisely.

## B2-Factory Runtime Contract

Each compiled plugin side (`server/index.mjs`, `web/index.mjs`) is a single self-contained ES2022 module with **zero residual static `import`, `export ... from`, or dynamic `import()` statements**:

```js
export default (__flowayImport) => {
  const { defineUpstreamControlPlaneRegistration } = __flowayImport('@floway-dev/upstream-control-plane');
  // ... bundled plugin code and private third-party dependencies ...
  return { default: { setup(ctx) { ctx.registerUpstream(registration); } } };
};
```

- **Server entry (`src/server/index.ts`)**: `export default { setup(ctx) { ctx.registerUpstream(controlPlaneRegistration); } }`.
- **Web entry (`src/web/index.tsx`)**: `export default { setup(ctx) { ctx.registerUpstream(webRegistration); } }`.
- **Web Standard APIs only**: plugins must never import `node:*` or `cloudflare:*` builtins. Use `fetch`, `crypto`, `URL`, `TextEncoder`, `ReadableStream`, and whitelisted host modules.
- **Private third-party dependencies** (such as `uuid`, `oauth4webapi`, `@noble/hashes`, or `@fluentui/react-icons`) are bundled directly into the plugin side chunk using runtime-agnostic ESM conditions (`worker`, `browser`, `module`, `import`, `default`).
- **Non-whitelisted `@floway-dev/*` imports** are rejected at build time.

## Whitelisted Host Modules

### Server (`HOST_SERVER_MODULE_SPECIFIERS`)
- `@floway-dev/gateway-repo`, `@floway-dev/gateway-runtime`
- `@floway-dev/http`, `@floway-dev/json-shared`, `@floway-dev/pipeline`, `@floway-dev/platform`, `@floway-dev/pricing`
- `@floway-dev/protocols/*` (`anthropic-messages`, `common`, `decision`, `gemini-generate-content`, `openai-alpha-search`, `openai-audio`, `openai-chat-completions`, `openai-completions`, `openai-embeddings`, `openai-images`, `openai-responses`, `rerank`)
- `@floway-dev/translate`, `@floway-dev/translate/{decision,images,lowering,rerank}`
- `@floway-dev/upstream`, `@floway-dev/upstream-control-plane`, `@floway-dev/upstream-shared`
- `hono`, `hono/client`, `zod`

### Web (`HOST_WEB_MODULE_SPECIFIERS`)
- `@floway-dev/pricing`, `@floway-dev/upstream-shared`, `@floway-dev/upstream-web`
- `@floway-dev/web-i18n`, `@floway-dev/web-lib`, `@floway-dev/web-ui`, `@floway-dev/web-ui/markdown`, `@floway-dev/web-winui`
- `hono/client`, `react`, `react/jsx-runtime`, `react-dom`, `react-hook-form`, `zod`

## Web Styling, Icons, and Locales

- **CSS (`web/style.css`)**: generated automatically by UnoCSS (`presetWind3` + Floway's `@floway-dev/web-winui/unocss-preset`) scanning only the plugin's own `.ts`/`.tsx` sources with `preflights: false` so host styles are never reset.
  - Use Floway's Fluent components through `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`.
  - Do not use `font-mono` as a UnoCSS utility (it is owned by `@floway-dev/web-winui`'s monospace stylesheet).
- **SVG icons**: `.svg` and `.svg?no-inline` imports in plugin web code are automatically inlined as `data:image/svg+xml;base64,...` data URIs, or you may provide `{ kind: 'component', Component }`.
- **Locales (`web/locales/<lang>.json`)**: author plain vendor locale objects in `src/web/locales/en.ts` and `src/web/locales/zh-Hans.ts` (matching the structure under `upstreamVendors.<kind>`). The builder evaluates each module and emits JSON into the archive.

## Project Configuration (`floway.plugin.ts`)

```ts
import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

export default defineFlowayPlugin({
  id: 'acme.my-upstream',
  name: 'Acme Upstream',
  version: '0.1.0',
  description: 'Custom Floway upstream plugin',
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

## CLI Workflow

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-upstream-plugin

# Build .flwplg archive from floway.plugin.ts
floway-plugin build --config ./floway.plugin.ts --out ./dist

# Build a Floway built-in upstream as a .flwplg archive (inside the Floway repo)
floway-plugin build --builtin azure --out ./dist/plugins

# Validate a .flwplg archive offline against the host ABI table
floway-plugin check ./dist/acme.my-upstream-0.1.0.flwplg

# Regenerate or verify gateway/plugins/shared/src/host-compat.generated.ts
floway-plugin generate-host-compat
floway-plugin generate-host-compat --check
```

## Deploying to a Running Floway Server

Configure `.env` (never commit `.env`; keep `.env.example` committed):

```dotenv
FLOWAY_URL=http://127.0.0.1:8788
FLOWAY_ADMIN_KEY=your-admin-key
```

Upload the built `.flwplg` archive through Floway's admin dashboard (Plugins page) or the admin plugin API using `FLOWAY_URL` and `FLOWAY_ADMIN_KEY`, then verify the plugin reports `status: "active"` with zero error diagnostics.
