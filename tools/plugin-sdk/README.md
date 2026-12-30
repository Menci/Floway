# `@floway-dev/plugin-sdk`

SDK, host ABI fingerprint generator, offline archive verifier, scaffolder, self-hosted SDK packager, and Vite 8 / Rolldown `.flwplg` bundler for Floway plugins (upstream integrations, custom model metadata enrichers, models catalog transforms/formatters, data-plane pipeline stages, scheduled jobs, control-plane extension routes, and detail-page panels).

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

Whitelisted host modules are explicitly classified into two levels (`HOST_SERVER_MODULE_LEVELS` / `HOST_WEB_MODULE_LEVELS`): `standard` (recommended lower-friction surface — still without stability or backwards-compatibility guarantees) and `internal` (deeper host implementation modules that require explicit per-specifier opt-in via `internalHostModules` in `floway.plugin.ts`). Contributed third-party upstream kinds, models catalog IDs, pipeline stage IDs, and scheduled job IDs are namespaced as `<pluginId>:<slug>`; bare built-in upstream slugs require explicit `overridesBuiltin: true`.

Every plugin entry (`src/server/index.ts`, `src/web/index.tsx`) must export a named `setup` function (`export const setup = ...`), not `export default { setup }`. `@floway-dev/plugin-sdk` runtime helpers (`defineFlowayPlugin`, etc.) are config-time only in `floway.plugin.ts`; plugin entry files under `src/server/*` and `src/web/*` must import only types (`import type { ... } from '@floway-dev/plugin-sdk'`).

`@floway-dev/plugin-sdk` fingerprints every exported runtime symbol of whitelisted host modules and every declared plugin contract type (`HOST_COMPAT_TABLE` in `gateway/plugins/shared/src/host-compat.generated.ts`, plus the full TS ABI of whitelisted host modules in packaged `host-compat.json`), stamps each compiled `.flwplg` manifest with the exact hashes of both its imported runtime symbols and applicable base/contribution contract types, and lets both the CLI checker and the running Floway host surface precise symbol-level diagnostics when a plugin must be updated and rebuilt.

## Layout

- **`src/sdk/`** — plugin SDK core (independent of monorepo layout):
  - `config.ts`: `defineFlowayPlugin` and `floway.plugin.ts` validation composed from `pluginMetadataFields`.
  - `context.ts`: `ServerPluginContext` (extending `UpstreamPluginContext`, `ModelsCatalogPluginContext`, and `PipelineStagePluginContext`, all extending `PluginServerContext`, plus `registerCustomModelMetadata`, `registerScheduledJob`, and `registerControlRoutes`) and `WebPluginContext` (extending `UpstreamWebPluginContext`, which extends `PluginBaseContext`, plus `registerPanel({ component, load? })`). Scheduled job handlers receive `ScheduledJobRunContext` (extending `PluginServerContext` with `signal` and `runtimeLocation`).
  - `factory-bundle-plugin.ts`: internal Vite 8 / Rolldown plugin (`createPluginFactoryBundler`) that bundles a plugin side (`server` or `web`) into a self-contained ES2022 factory module (`export default (__flowayImport) => ({ setup });`), externalizes only whitelisted host specifiers, rejects platform builtins (`node:*`, `cloudflare:*`, `bun:*`, `deno:*`, `workerd:*`) and non-whitelisted host packages/subpaths, captures exported names for `setup` validation, and audits emitted JS with `auditFactoryModuleSource`.
  - `builder.ts`: `buildPluginArchive` (`floway.plugin.ts` config builder), named `setup` export verification, UnoCSS scoped styling (omitting empty `web/style.css`), base64 SVG inlining, locale JSON compilation, manifest-ID-based stale `.flwplg` cleanup, and timezone-deterministic `fflate` ZIP packaging.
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

## Models Catalog Contributions (`contributions.modelsCatalog`)

Server plugins may customize data-plane model discovery (distinct from an upstream provider's `catalogMode`) without shipping a `web` entry. Declare non-empty `contributions.modelsCatalog.transforms` and/or `contributions.modelsCatalog.formatters` (each `{ id: '<pluginId>:<slug>', order?: number }`, integer `order` defaulting to `0`, ties broken lexicographically by `id`) and register handlers in `export const setup = (ctx: ModelsCatalogPluginContext) => { ... }` (or `ServerPluginContext` for combined upstream + catalog plugins):

- **Transform routes (6 routes; NOT `/api/models`)**: `GET /v1/models`, `GET /models`, `GET /v1beta/models`, `GET /azure-api.codex/models`, `GET /v1beta/models/:modelId`, and `GET /v1/models/:modelId`.
- **Formatter routes (4 list routes only; NOT `:modelId`)**: `GET /v1/models`, `GET /models`, `GET /v1beta/models`, and `GET /azure-api.codex/models`.
- **Contract**: `formatter.match(ctx)` must return a synchronous `boolean` (non-boolean returns throw). The catalog is loaded once into frozen `ModelsCatalogEntry` items (`{ model: Readonly<PublicModel>, contributions: readonly ModelsCatalogContribution[] }`, exposing backing `{ upstream: CatalogUpstreamMeta, model: Readonly<UpstreamModel> }` rows for real models and flattened narrowed targets for aliases, or `[]` for synthetic entries). Transforms receive `readonly ModelsCatalogEntry[]` (clone entries/models and nested objects before editing). Formatters match in `(order, id)` order ahead of the lower-priority built-in formatters (Gemini, Codex, Pi, OMP, TypeSafe, Claude Code, and the default OpenAI/Anthropic superset); the winning formatter receives the transformed `readonly ModelsCatalogEntry[]` directly (`format(entries, ctx)`), may apply further client-specific filtering or read `entry.contributions`, and its returned `Response` is passed through verbatim. Transform/formatter errors surface as HTTP `502` (Gemini `UNAVAILABLE` on `:modelId` routes and for Gemini clients on list routes, `internal_error` debug envelope for Pi/OMP clients on list routes, and `api_error` for other list callers), and a removed `:modelId` lookup returns `404` (`NOT_FOUND`).
- **Context & isolation**: `ModelsCatalogRequestContext` extends `PluginServerContext` (`pluginId`, `kv`, `files`) and adds `signal: AbortSignal` (the request's abort signal). `ctx.user` (`ModelsCatalogUser`) and `ctx.apiKey` (`ModelsCatalogApiKey`) are frozen public DTOs with no credentials; auth/sensitive headers and `?key=` query parameters are stripped; every plugin invocation (`formatter.match`, each `transform`, `formatter.format`) receives its owning plugin's bound `PluginServerContext` plus a fresh `Headers` and `URL` clone.

```ts
// floway.plugin.ts (server-only; web omitted)
import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

export default defineFlowayPlugin({
  id: 'acme.catalog-curator',
  name: 'Acme Catalog Curator',
  version: '0.1.0',
  description: 'Transforms and formats model listings for Acme clients',
  contributions: {
    modelsCatalog: {
      transforms: [{ id: 'acme.catalog-curator:hide-pro', order: 10 }],
      formatters: [{ id: 'acme.catalog-curator:acme-feed', order: 10 }],
    },
  },
  server: { entry: './src/server/index.ts' },
});
```

```ts
// src/server/index.ts (type-only import from @floway-dev/plugin-sdk)
import type { ModelsCatalogEntry, ModelsCatalogPluginContext } from '@floway-dev/plugin-sdk';

export const setup = (ctx: ModelsCatalogPluginContext): void => {
  ctx.registerModelsTransform('acme.catalog-curator:hide-pro', async (entries, req) => {
    if (req.signal.aborted || req.headers.get('x-acme-tier') !== 'lite') return entries;
    await req.kv.increment('lite-requests');
    return entries
      .filter(entry => !entry.model.id.includes('pro'))
      .map((entry): ModelsCatalogEntry => ({
        ...entry,
        model: { ...entry.model, display_name: `[Lite] ${entry.model.display_name}` },
      }));
  });

  ctx.registerModelsFormatter('acme.catalog-curator:acme-feed', {
    match: req => req.headers.get('x-acme-format') === 'v1',
    format: (entries, req) => Response.json({
      pluginId: req.pluginId,
      tenant: req.user.username,
      models: entries
        .filter(entry => entry.model.kind === 'generation')
        .map(({ model, contributions }) => ({
          id: model.id,
          label: model.display_name,
          upstreams: contributions.map(c => c.upstream.name),
        })),
    }),
  });
};
```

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
  type CatalogUpstreamMeta,
  type CustomAuthStyle,
  type CustomModelMetadataContext,
  type CustomModelMetadataEnricher,
  type CustomModelMetadataEntry,
  type ModelsCatalogApiKey,
  type ModelsCatalogContribution,
  type ModelsCatalogEntry,
  type ModelsCatalogFormatter,
  type ModelsCatalogPluginContext,
  type ModelsCatalogRequestContext,
  type ModelsCatalogTransform,
  type ModelsCatalogUser,
  type PluginArchiveCheckResult,
  type PluginBaseContext,
  type PluginControlRoutesAppLike,
  type PluginControlRoutesAuth,
  type PluginControlRoutesAuthMethod,
  type PluginControlRoutesAuthPolicy,
  type PluginControlRoutesContribution,
  type PluginControlRoutesContributionInput,
  type PluginControlRoutesUser,
  type PluginControlRoutesVars,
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
  type PipelineStagePluginContext,
  type PluginModelsCatalogContributionEntry,
  type PluginModelsCatalogContributions,
  type PluginModule,
  type PluginPanelComponent,
  type PluginPanelContribution,
  type PluginPanelFetch,
  type PluginPanelLoadContext,
  type PluginPanelLoader,
  type PluginPanelProps,
  type PluginPanelRegistration,
  type PluginPipelineStageContribution,
  type PluginScheduledJobContribution,
  type PluginScheduledJobHandler,
  type PluginServerContext,
  type PluginStorageListOptions,
  type PluginStorageListPage,
  type PluginStorageTtlOptions,
  type PublicModel,
  type PublicModelAliasedFrom,
  type ScheduledJobRunContext,
  type ServerPluginContext,
  type UpstreamModel,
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
