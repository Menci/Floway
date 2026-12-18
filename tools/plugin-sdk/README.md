# `@floway-dev/plugin-sdk`

SDK, host ABI fingerprint generator, offline archive verifier, scaffolder, and Vite 8 / Rolldown `.flwplg` bundler for Floway upstream plugins.

## Core Architectural Invariant

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility at any time without backwards-compatibility shims.**

`@floway-dev/plugin-sdk` fingerprints every runtime exported TypeScript symbol of every whitelisted host module (`HOST_COMPAT_TABLE` in `gateway/plugins/shared/src/host-compat.generated.ts`), stamps each compiled `.flwplg` manifest with the exact hashes of the symbols it imports, and lets both the CLI checker and the running Floway host surface precise symbol-level diagnostics when a plugin must be updated and rebuilt.

## Layout

- **`src/sdk/`** — published SDK core (independent of monorepo layout):
  - `config.ts`: `defineFlowayPlugin` and `floway.plugin.ts` validation composed from `pluginMetadataFields`.
  - `factory-bundle-plugin.ts`: Vite 8 / Rolldown plugin (`pluginFactoryBundler`) that bundles a plugin side (`server` or `web`) into a self-contained ES2022 factory module (`export default (__flowayImport) => ({ setup });`), externalizes only whitelisted host specifiers, rejects platform builtins (`node:*`, `cloudflare:*`, `bun:*`, `deno:*`, `workerd:*`) and non-whitelisted host packages/subpaths, and audits emitted JS with `scanPluginEntryModule`.
  - `builder.ts`: `buildPluginArchive` (`floway.plugin.ts` config builder), UnoCSS scoped styling (omitting empty `web/style.css`), base64 SVG inlining, locale JSON compilation, stale `.flwplg` cleanup, and timezone-deterministic `fflate` ZIP packaging.
  - `checker.ts`: `checkPluginArchive` delegating archive unpacking and structural audit to `unpackAndAuditPluginArchive`, evaluating host ABI compatibility, optional server runtime smoke checks, and `./dist/*.flwplg` auto-discovery.
  - `init.ts`: `initPluginProject` scaffolder preserving existing `.env`, seeding `FLOWAY_URL`, auto-detecting `.floway/floway-plugin-sdk-*.tgz`, and safely escaping interpolated values.
  - `cli-commands.ts`: declarative subcommand registry with lazy command loading, `--help` / `help [command]`, and `--version`.
- **`src/repo/`** — monorepo-only tooling:
  - `builtin-builder.ts`: dynamically discovers built-in upstreams under `upstreams/*` (excluding `core`) and packages them with `buildBuiltinPluginArchive`.
  - `host-compat-gen.ts`: TypeScript 7 Compiler API (`typescript/unstable/sync`) fingerprint generator (`generateHostCompatTable`, `checkHostCompatFile`, `writeHostCompatFile`) probing both `gateway/plugins/runtime` and `web/app`.
  - `cli.ts`: monorepo CLI entry composing SDK commands with `--builtin` builds and `generate-host-compat`.

## CLI Usage

```bash
# Scaffold a new plugin workspace
floway-plugin init ./my-plugin [--id acme.my-plugin] [--name "My Plugin"] [--version 0.1.0] [--kind my-plugin] [--display-name "My Plugin"] [--url http://127.0.0.1:8788] [--sdk-tarball <path|spec>] [--force]

# Build from floway.plugin.ts
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]

# Package one or all built-in upstreams discovered under upstreams/* (monorepo CLI)
floway-plugin build --builtin <vendor|all> [--out ./dist/plugins]

# Check a compiled .flwplg archive offline (auto-discovers a single .flwplg in ./dist when omitted)
floway-plugin check [./dist/my-plugin-0.1.0.flwplg]

# Regenerate or check host-compat.generated.ts (monorepo CLI)
floway-plugin generate-host-compat [--check] [--out <path>]
```

## Programmatic API

```ts
import {
  buildBuiltinPluginArchive,
  buildPluginArchive,
  checkHostCompatFile,
  checkPluginArchive,
  defineFlowayPlugin,
  discoverBuiltinUpstreamVendors,
  generateHostCompatTable,
  initPluginProject,
  pluginFactoryBundler,
  runCli,
  writeHostCompatFile,
  type PluginBaseContext,
  type PluginModule,
  type UpstreamPluginContext,
} from '@floway-dev/plugin-sdk';
```

See [SKILL.md](./SKILL.md) for the complete plugin authoring guide.
