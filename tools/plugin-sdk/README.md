# `@floway-dev/plugin-sdk`

SDK, host ABI fingerprint generator, offline archive verifier, scaffolder, self-hosted SDK packager, and Vite 8 / Rolldown `.flwplg` bundler for Floway plugins.

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

Whitelisted host modules are explicitly classified into two levels (`HOST_SERVER_MODULE_LEVELS` / `HOST_WEB_MODULE_LEVELS`): `standard` (recommended lower-friction surface — still without stability or backwards-compatibility guarantees) and `internal` (deeper host implementation modules that require explicit per-specifier opt-in via `internalHostModules` in `floway.plugin.ts`). Contributed third-party upstream kinds and scheduled job IDs are namespaced as `<pluginId>:<slug>`; bare built-in upstream slugs require explicit `overridesBuiltin: true`.

`@floway-dev/plugin-sdk` fingerprints every exported runtime symbol of whitelisted host modules and every declared plugin contract type (`HOST_COMPAT_TABLE` in `gateway/plugins/shared/src/host-compat.generated.ts`, plus the full TS ABI of whitelisted host modules in packaged `host-compat.json`), stamps each compiled `.flwplg` manifest with the exact hashes of both its imported runtime symbols and applicable base/contribution contract types, and lets both the CLI checker and the running Floway host surface precise symbol-level diagnostics when a plugin must be updated and rebuilt.

## Layout

- **`src/sdk/`** — plugin SDK core (independent of monorepo layout):
  - `config.ts`: `defineFlowayPlugin` and `floway.plugin.ts` validation composed from `pluginMetadataFields`.
  - `context.ts`: `ServerPluginContext` (extending `UpstreamPluginContext` and `PluginServerContext`, providing `kv`, `files`, `registerUpstream`, `registerCustomModelMetadata`, and `registerScheduledJob`) and `WebPluginContext` (extending `UpstreamWebPluginContext` and `PluginBaseContext`). Scheduled job handlers receive `ScheduledJobRunContext` (extending `PluginServerContext` with `signal` and `runtimeLocation`).
  - `factory-bundle-plugin.ts`: internal Vite 8 / Rolldown plugin (`createPluginFactoryBundler`) that bundles a plugin side (`server` or `web`) into a self-contained ES2022 factory module (`export default (__flowayImport) => ({ setup });`), externalizes only whitelisted host specifiers, rejects platform builtins (`node:*`, `cloudflare:*`, `bun:*`, `deno:*`, `workerd:*`) and non-whitelisted host packages/subpaths, and audits emitted JS with `auditEntryModuleSource`.
  - `builder.ts`: `buildPluginArchive` (`floway.plugin.ts` config builder), UnoCSS scoped styling (omitting empty `web/style.css`), base64 SVG inlining, locale JSON compilation, manifest-ID-based stale `.flwplg` cleanup, and timezone-deterministic `fflate` ZIP packaging.
  - `checker.ts`: `checkPluginArchive` delegating archive unpacking and structural audit to `unpackAndAuditPluginArchive`, evaluating host ABI compatibility with disjoint `archiveError` and `diagnostics`, and `./dist/*.flwplg` auto-discovery.
  - `compat-diff.ts`: `parseHostCompatTable`, `diffHostCompatTables`, and `formatHostCompatDiff` for reporting ABI changes across SDK updates.
  - `env.ts`: `loadFlowayUrl`, `loadFlowayAdminConfig`, `buildAdminAuthHeaders`, and `readHttpErrorMessage`.
  - `init.ts`: `initPluginProject` scaffolder preserving existing `.env`, seeding `FLOWAY_URL`, auto-detecting `.floway/floway-plugin-sdk-*.tgz`, and safely escaping interpolated values.
  - `update-sdk.ts`: atomic self-hosted SDK sync (`meta.json` -> tarball SHA-256 verification -> `pnpm install --ignore-scripts --no-frozen-lockfile` with rollback -> `SKILL.md` refresh -> ABI diff -> `tsc --noEmit`).
  - `upload.ts`: unified idempotent `POST /api/plugins` install/update and `POST /api/plugins/validate` (`--dry-run`) archive uploader.
  - `cli-commands.ts`: declarative subcommand registry with lazy command loading, `--help` / `help [command]`, and `--version`.
  - `exports.ts`, `standalone-index.ts` & `standalone-bin.ts`: shared public SDK export surface, standalone library entry (`dist/index.mjs`), and thin CLI shim (`dist/cli.mjs`).
- **`src/repo/`** — monorepo-only tooling (`@floway-dev/plugin-sdk/repo`):
  - `index.ts`: library barrel re-exporting monorepo tooling without importing direct-execution CLI entrypoints.
  - `builtin-builder.ts`: dynamically discovers built-in upstreams under `upstreams/*` (excluding `core`) and packages them with `buildBuiltinPluginArchive`.
  - `host-compat-gen.ts`: TypeScript 7 Compiler API (`typescript/unstable/sync`) fingerprint generator (`generateHostCompatTable`, `checkHostCompatFile`, `writeHostCompatFile`) probing both `gateway/app` and `web/app`.
  - `pack-sdk.ts` & `tar.ts`: packages the deterministic self-hosted `@floway-dev/plugin-sdk` tarball, `meta.json`, and `skill.md` into `web/app/dist/client/api/plugins/sdk/`, rewriting internal `.d.ts` references so `tsconfig.json` exposes only whitelisted host modules.
  - `cli.ts`: direct-execution monorepo CLI entry composing SDK commands with `--builtin` builds, `generate-host-compat`, and `pack-sdk`.

## CLI Usage

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-plugin [--id acme.my-plugin] [--name "My Plugin"] [--version 0.1.0] [--kind my-plugin] [--display-name "My Plugin"] [--force]

# Build from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Package one or all built-in upstreams discovered under upstreams/* (monorepo CLI)
floway-plugin build --builtin <vendor|all> [--out ./dist/plugins]

# Check a compiled .flwplg archive offline (auto-discovers a single .flwplg in ./dist when omitted)
floway-plugin check [./dist/my-plugin-0.1.0.flwplg]

# Update SDK tarball from a running Floway instance (public, no admin key)
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]

# Validate or idempotently install/update a compiled .flwplg archive on a running Floway instance
floway-plugin upload [./dist/my-plugin-0.1.0.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]

# Regenerate or check host-compat.generated.ts (monorepo CLI)
floway-plugin generate-host-compat [--check] [--out <path>]

# Pack the self-hosted SDK distribution bundle (monorepo CLI)
floway-plugin pack-sdk [--out <dir>] [--commit <sha>]
```

## Programmatic API

```ts
import {
  buildPluginArchive,
  checkPluginArchive,
  defineFlowayPlugin,
  diffHostCompatTables,
  formatHostCompatDiff,
  initPluginProject,
  loadFlowayAdminConfig,
  loadFlowayUrl,
  parseHostCompatTable,
  PLUGIN_KV_MAX_VALUE_BYTES,
  PLUGIN_STORAGE_DEFAULT_LIST_LIMIT,
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
  PLUGIN_STORAGE_MAX_LIST_LIMIT,
  runSdkCli,
  updatePluginSdk,
  uploadPluginArchive,
  type CustomAuthStyle,
  type CustomModelMetadataContext,
  type CustomModelMetadataEnricher,
  type CustomModelMetadataEntry,
  type PluginArchiveCheckResult,
  type PluginBaseContext,
  type PluginCustomModelMetadataContribution,
  type PluginFileByteRange,
  type PluginFileEntry,
  type PluginFileMetadata,
  type PluginFilePutOptions,
  type PluginFileReadOptions,
  type PluginFileStore,
  type PluginFileStreamEntry,
  type PluginKvCompareAndSetOptions,
  type PluginKvConditionalWriteResult,
  type PluginKvEntry,
  type PluginKvIncrementOptions,
  type PluginKvIncrementTtlMode,
  type PluginKvStore,
  type PluginModule,
  type PluginScheduledJobContribution,
  type PluginScheduledJobHandler,
  type PluginServerContext,
  type PluginStorageListOptions,
  type PluginStorageListPage,
  type PluginStorageTtlOptions,
  type ScheduledJobRunContext,
  type ServerPluginContext,
  type UpstreamPluginContext,
  type UpstreamWebPluginContext,
  type WebPluginContext,
} from '@floway-dev/plugin-sdk';

import {
  buildBuiltinPluginArchive,
  checkHostCompatFile,
  discoverBuiltinUpstreamVendors,
  generateHostCompatTable,
  packSdkDistribution,
  writeHostCompatFile,
} from '@floway-dev/plugin-sdk/repo';
```
