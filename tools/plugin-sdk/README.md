# `@floway-dev/plugin-sdk`

SDK, host ABI fingerprint generator, offline archive verifier, scaffolder, self-hosted SDK packager, and Vite 8 / Rolldown `.flwplg` bundler for Floway upstream plugins.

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
- **Residual-Import Auditor (`src/audit.ts`)**: Delegates to `scanPluginEntryModule` (`@floway-dev/gateway-plugins/archive`) using `acorn` to guarantee zero residual `ImportDeclaration`, `ExportAllDeclaration`, `ExportNamedDeclaration` with `source`, or dynamic `ImportExpression`.
- **`.flwplg` Builder (`src/builder.ts`)**:
  - Builds both standalone `floway.plugin.ts` projects and Floway's 8 built-in upstreams (`--builtin <vendor|all>`).
  - Generates scoped UnoCSS utilities (`web/style.css`) with `@floway-dev/web-winui/unocss-config` and `preflights: false`.
  - Inlines `.svg` and `.svg?no-inline` imports as base64 data URIs.
  - Evaluates TypeScript/JSON locale modules into `web/locales/<lang>.json`.
  - Emits validated `manifest.json` and deterministic `fflate` ZIP archives (`<id>-<version>.flwplg`). Keep `description` in `floway.plugin.ts` very short (half a line to one line) since Floway renders `version | author | description` inline on each plugin card.
- **Offline Archive Checker (`src/checker.ts` / `src/checker-core.ts`)**: Unpacks `.flwplg`, validates `manifest.json` and archive paths, verifies all declared files and locale JSONs exist, audits JS bundles via `scanPluginEntryModule`, runs `evaluateHostCompatSide` against `HOST_COMPAT_TABLE`, and executes patched-`sval` syntax/load verification for Cloudflare Workers compatibility.
- **Self-Hosted SDK Distribution (`src/pack-sdk.ts`, `src/update-sdk.ts`, `src/upload.ts`, `src/compat-diff.ts`)**:
  - `pack-sdk` emits host `.d.ts` declarations, `tsconfig.json`, `host-compat.json`, bundled standalone CLI (`dist/cli.mjs`) and library (`dist/index.mjs`), templates, and `SKILL.md` into `web/app/dist/client/api/plugins/sdk/{meta.json,skill.md,tarballs/*.tgz}`.
  - `update-sdk` fetches `meta.json` and the matching tarball from a running Floway server using `FLOWAY_URL` + `FLOWAY_ADMIN_KEY`, verifies SHA-256, installs via `pnpm install`, refreshes `.agents/skills/floway-plugin/SKILL.md`, reports breaking ABI diffs, and runs `tsc --noEmit`.
  - `upload` validates (`--dry-run`), installs (`POST /api/plugins`), or upgrades (`PUT /api/plugins/:id`) compiled `.flwplg` archives directly from the CLI.
- **Project Scaffolder (`src/init.ts`)**: Creates a ready-to-build plugin workspace with `.env`, `.env.example`, `.gitignore`, `floway.plugin.ts`, server and web entries, `en`/`zh-Hans` locales, `AGENTS.md`, and `.agents/skills/floway-plugin/SKILL.md`.

## CLI Usage

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-plugin [--id acme.my-plugin] [--name "My Plugin"] [--version 0.1.0] [--kind my-plugin] [--display-name "My Plugin"] [--sdk-tarball <spec>] [--force]

# Build from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Package one or all of Floway's 8 built-in upstreams as .flwplg archives (in-repo)
floway-plugin build --builtin <azure|chatgpt|claude-code|copilot|custom|kimi-code|ollama|vertex|all> [--out ./dist/plugins]

# Check a compiled .flwplg archive offline
floway-plugin check ./dist/my-plugin-0.1.0.flwplg

# Update SDK tarball from a running Floway instance
floway-plugin update-sdk [--url <url>] [--admin-key <key>] [--force] [--skip-typecheck]

# Validate, install, or upgrade a compiled .flwplg archive on a running Floway instance
floway-plugin upload [./dist/my-plugin-0.1.0.flwplg] [--dry-run] [--upgrade] [--id <pluginId>] [--url <url>] [--admin-key <key>]

# Regenerate or check host-compat.generated.ts (in-repo)
floway-plugin generate-host-compat [--check] [--out <path>]

# Pack the self-hosted SDK distribution bundle (in-repo)
floway-plugin pack-sdk [--out <dir>] [--commit <sha>]
```

See [SKILL.md](./SKILL.md) for the complete plugin authoring guide.
