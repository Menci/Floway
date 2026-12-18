# `@floway-dev/plugin-sdk`

SDK, host ABI fingerprint generator, offline archive verifier, scaffolder, and Vite 8 / Rolldown `.flwplg` bundler for Floway upstream plugins.

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

`@floway-dev/plugin-sdk` fingerprints every exported TypeScript symbol of every whitelisted host module (`HOST_COMPAT_TABLE` in `gateway/plugins/shared/src/host-compat.generated.ts`), stamps each compiled `.flwplg` manifest with the exact hashes of the symbols it imports, and lets both the CLI checker and the running Floway host surface precise symbol-level diagnostics when a plugin must be updated and rebuilt.

## Features

- **Per-Symbol TypeScript ABI Generator (`src/host-compat-gen.ts`)**: Uses the TypeScript 7 Compiler API (`typescript/unstable/sync`) to compute deterministic 10-character SHA-256 signature hashes for every export across `HOST_SERVER_MODULE_SPECIFIERS` and `HOST_WEB_MODULE_SPECIFIERS`, writing `gateway/plugins/shared/src/host-compat.generated.ts` and supporting `--check` drift verification.
- **Factory Module Bundler (`src/b2-factory-plugin.ts`)**: Vite 8 / Rolldown plugin that bundles a plugin side (`server` or `web`) into a single self-contained ES2022 factory module (`export default (__flowayImport) => ({ setup });`):
  - Externalizes only the side's whitelisted host specifiers.
  - Rejects `node:*`, `cloudflare:*`, and non-whitelisted `@floway-dev/*` imports.
  - Bundles plugin-private third-party packages with Web Standard / ESM resolution conditions.
  - Rewrites every static import/re-export to `__flowayImport(...)` and records exact imported symbol sets.
- **Residual-Import Auditor (`src/audit.ts`)**: Delegates to `scanPluginEntryModule` (`@floway-dev/gateway-plugins/archive`) using `oxc-parser` to guarantee zero residual `ImportDeclaration`, `ExportAllDeclaration`, `ExportNamedDeclaration` with `source`, or dynamic `ImportExpression`.
- **`.flwplg` Builder (`src/builder.ts`)**:
  - Builds both standalone `floway.plugin.ts` projects and Floway's 8 built-in upstreams (`--builtin <vendor|all>`).
  - Generates scoped UnoCSS utilities (`web/style.css`) with `@floway-dev/web-winui/unocss-config` and `preflights: false`.
  - Inlines `.svg` and `.svg?no-inline` imports as base64 data URIs.
  - Evaluates TypeScript/JSON locale modules into `web/locales/<lang>.json`.
  - Emits validated `manifest.json` and deterministic `fflate` ZIP archives (`<id>-<version>.flwplg`). Keep `description` in `floway.plugin.ts` very short (half a line to one line) since Floway renders `version | author | description` inline on each plugin card.
- **Offline Archive Checker (`src/checker.ts`)**: Unpacks `.flwplg`, validates `manifest.json` and archive paths, verifies all declared files and locale JSONs exist, audits JS bundles via `scanPluginEntryModule`, and runs `evaluateHostCompatSide` against `HOST_COMPAT_TABLE`.
- **Project Scaffolder (`src/init.ts`)**: Creates a ready-to-build plugin workspace with `.env`, `.env.example`, `.gitignore`, `floway.plugin.ts`, server and web entries, `en`/`zh-Hans` locales, `AGENTS.md`, and `.agents/skills/floway-plugin/SKILL.md`.

## CLI Usage

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-plugin [--id acme.my-plugin] [--name "My Plugin"] [--version 0.1.0] [--kind my-plugin] [--display-name "My Plugin"] [--force]

# Build from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Package one or all of Floway's 8 built-in upstreams as .flwplg archives
floway-plugin build --builtin <azure|chatgpt|claude-code|copilot|custom|kimi-code|ollama|vertex|all> [--out ./dist/plugins]

# Check a compiled .flwplg archive offline
floway-plugin check ./dist/my-plugin-0.1.0.flwplg

# Regenerate or check host-compat.generated.ts
floway-plugin generate-host-compat [--check] [--out <path>]
```

## Programmatic API

```ts
import {
  auditPluginBundleJs,
  b2FactoryPlugin,
  buildPluginArchive,
  checkPluginArchive,
  defineFlowayPlugin,
  generateHostCompatTable,
  initPluginProject,
  syncHostCompatFile,
  type PluginContext,
  type PluginModule,
} from '@floway-dev/plugin-sdk';
```

See [SKILL.md](./SKILL.md) for the complete plugin authoring guide.
