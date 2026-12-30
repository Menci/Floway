---
name: floway-plugin
description: Build, validate, update SDK versions, and deploy Floway `.flwplg` plugins (custom upstreams, custom model metadata providers, and server/web extensions) with `@floway-dev/plugin-sdk`.
---

# Floway Plugin Development

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility without backwards-compatibility shims.**

## Workflow

1. **Prepare the SDK first (public, no credentials needed):**
   - Empty directory: fetch `<FLOWAY_URL>/api/plugins/sdk/meta.json` and `/api/plugins/sdk/tarballs/<filename>` into `.floway/`, verify SHA-256, and install `@floway-dev/plugin-sdk` + `typescript` immediately before asking questions.
   - Existing plugin workspace (`floway.plugin.ts` present): run `pnpm exec floway-plugin update-sdk --url <FLOWAY_URL>` first.
   - Unrelated files present: ask which subdirectory to create.
2. **Clarify requirements:** Ask what kind of plugin to build — custom upstream (API/protocols, auth/config fields, model catalog mode), server-only `customModelMetadata` provider (raw `/models` fields, enrichment/pricing/KV caching rules), or another extension — without asking for `FLOWAY_ADMIN_KEY` or deployment confirmation yet.
3. **Scaffold, implement, and verify locally:** Run `floway-plugin init` (for server-only plugins, remove `src/web` and omit `web` in `floway.plugin.ts`; if skipping `init`, also add `tsconfig.json` extending `@floway-dev/plugin-sdk/tsconfig.json` and run `pnpm exec tsc --noEmit` / `pnpm exec floway-plugin build|check`), write `FLOWAY_URL=<FLOWAY_URL>` to `.env` (leave `FLOWAY_ADMIN_KEY=` blank), implement the plugin, and pass `pnpm run typecheck`, `pnpm run build`, and `pnpm run check` with 0 errors.
4. **Offer deployment safely:** Only after `check` passes, ask whether to install/update the `.flwplg` onto `<FLOWAY_URL>`. Prefer asking the user to fill `FLOWAY_ADMIN_KEY` into `.env` themselves (then run `pnpm run upload:dry-run` and `pnpm run upload`) or upload `.flwplg` in the Floway Plugins page, rather than pasting keys in chat. Never log, echo, or commit `.env`.

## Bootstrap

`@floway-dev/plugin-sdk` is self-hosted on every Floway server at `/api/plugins/sdk/{meta.json,skill.md,tarballs/<filename>}` (no auth):

```bash
export FLOWAY_URL="http://127.0.0.1:8788"
mkdir -p .floway
META_JSON="$(curl -fsSL "$FLOWAY_URL/api/plugins/sdk/meta.json")"
TARBALL="$(printf '%s' "$META_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).filename)")"
EXPECTED_SHA="$(printf '%s' "$META_JSON" | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).sha256)")"
curl -fsSL "$FLOWAY_URL/api/plugins/sdk/tarballs/$TARBALL" -o ".floway/$TARBALL"
node -e "const fs=require('fs'),c=require('crypto');const actual=c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex');if(actual!==process.argv[2]){console.error('SHA-256 mismatch:',actual,'!==',process.argv[2]);process.exit(1);}" ".floway/$TARBALL" "$EXPECTED_SHA"
pnpm init && pnpm add -D "file:./.floway/$TARBALL" typescript --ignore-scripts
```

Once plugin details are known:

```bash
pnpm exec floway-plugin init . --url "$FLOWAY_URL" --sdk-tarball "file:./.floway/$TARBALL" --force
pnpm install --ignore-scripts
```

## Minimal Server-Only `customModelMetadata` Plugin

Omit `web` in `floway.plugin.ts` and export named `setup` from `src/server/index.ts`:

```ts
// floway.plugin.ts (runtime imports from '@floway-dev/plugin-sdk' allowed here)
import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

export default defineFlowayPlugin({
  id: 'acme.meta',
  name: 'Acme Metadata',
  version: '0.1.0',
  description: 'Enriches Acme custom upstream model metadata and pricing',
  contributions: {
    customModelMetadata: [{ id: 'acme.meta:catalog', displayName: 'Acme Catalog' }],
  },
  server: { entry: './src/server/index.ts' },
});
```

```ts
// src/server/index.ts (ONLY `import type` from '@floway-dev/plugin-sdk' here)
import type {
  CustomModelMetadataPluginContext,
  CustomModelMetadataProvider,
} from '@floway-dev/plugin-sdk';
import { parseNonNegativeDecimalString, tokenBasePricing } from '@floway-dev/pricing';
import { isRecord, reconcileGenerationForEndpoints } from '@floway-dev/upstream-shared';

const provider: CustomModelMetadataProvider = {
  id: 'acme.meta:catalog',
  displayName: 'Acme Catalog',
  parseRawModel(rawItem, parsed) {
    if (!isRecord(rawItem)) return;
    const prompt = typeof rawItem.prompt_per_1m === 'string'
      ? parseNonNegativeDecimalString(rawItem.prompt_per_1m)
      : undefined;
    const generation = parsed.kind === 'generation'
      ? reconcileGenerationForEndpoints(
          { ...parsed.generation, modalities: { input: ['text', 'image'], output: ['text'] } },
          parsed.endpoints,
        )
      : undefined;
    return {
      ...parsed,
      ...(prompt !== undefined ? { pricing: tokenBasePricing({ input_tokens: prompt }) } : {}),
      ...(generation !== undefined ? { generation } : {}),
    };
  },
  async enrichModels(models, ctx) {
    const cached = await ctx.kv.get<Record<string, string>>(`names:${ctx.upstreamId}`);
    if (!cached) return models;
    return models.map(m => (cached.value[m.upstreamModelId] ? { ...m, display_name: cached.value[m.upstreamModelId] } : m));
  },
};

export const setup = (ctx: CustomModelMetadataPluginContext): void => {
  ctx.registerCustomModelMetadata(provider);
};
```

## Rules

- **Web Standard APIs only**: never import `node:*` or `cloudflare:*` builtins; private npm packages are bundled automatically.
- **`@floway-dev/plugin-sdk` import boundary**: use runtime imports from `@floway-dev/plugin-sdk` (`defineFlowayPlugin`, `HOST_SERVER_MODULE_LEVELS`, `HOST_WEB_MODULE_LEVELS`) ONLY in `floway.plugin.ts`. Inside `src/server/*` and `src/web/*`, use `import type` from `@floway-dev/plugin-sdk` exclusively (never runtime imports).
- **Two-level host module exposure (`standard` vs `internal`)**: inspect `node_modules/@floway-dev/plugin-sdk/tsconfig.json`, `HOST_SERVER_MODULE_LEVELS`, `HOST_WEB_MODULE_LEVELS`, and `host-compat.json` for whitelisted host modules and `.d.ts` APIs; non-whitelisted `@floway-dev/*` imports fail at build time.
  - **Prefer `standard` host modules first**: they represent the lower-friction plugin surface (`@floway-dev/pipeline`, `@floway-dev/protocols/*`, `@floway-dev/translate*`, `@floway-dev/upstream*`, `@floway-dev/pricing`, `@floway-dev/json-shared`, `@floway-dev/web-*`, `hono`, `zod`, `react`, etc.). **`standard` is NOT a stability or backwards-compatibility guarantee** — Floway core freely breaks any module without retaining legacy shims.
  - **Opt into `internal` host modules only when needed**: deeper host modules (`@floway-dev/gateway-repo`, `@floway-dev/gateway-runtime`, `@floway-dev/http`, `@floway-dev/platform`) churn more often with internal host refactors. To use any `internal` module, list every imported specifier explicitly in `internalHostModules.server` / `internalHostModules.web` in `floway.plugin.ts` (unused or undeclared `internal` entries fail `build`; undeclared `internal` imports also fail `check` and runtime loading), and isolate calls to `internal` modules behind a small adapter file in your plugin so future host updates are easy to adapt.
- **Namespaced contribution IDs**: third-party upstream kinds and custom model metadata provider IDs MUST be namespaced as `<pluginId>:<slug>` (for example, `acme.my-plugin:my-upstream` or `acme.my-plugin:pricing`) so they never collide with future Floway built-ins or other plugins. Use a bare built-in slug ONLY when intentionally replacing an existing built-in upstream, paired with `overridesBuiltin: true`.
- **Custom upstream model metadata providers (`contributions.customModelMetadata`)**:
  - Requires a `server` entry (`contributions.customModelMetadata` must be non-empty when present) and each declared ID must be registered in `setup(ctx: CustomModelMetadataPluginContext)` via `ctx.registerCustomModelMetadata(provider)` with at least one of `parseRawModel` or `enrichModels`.
  - **Execution order & shape**: providers attached on a `custom` upstream (`config.metadataProviders`) execute sequentially provider-by-provider — for each provider, `parseRawModel(rawItem, parsed, ctx)` runs on every auto-discovered model, then `enrichModels(models, ctx)` runs on that batch before handing off to the next provider. `parsed` starts as a normalized `UpstreamModelConfig` (`kind`, `endpoints`, `upstreamModelId`, plus any standard parsed `display_name`/`limits`/`pricing`/`generation`).
  - **Mutation, aliasing & uniqueness**: `parseRawModel` receives a clone of `parsed`; returning `void`/`undefined` leaves the model unchanged and discards in-place mutations. `parseRawModel` must NOT change `upstreamModelId` (set `publicModelId` to alias). Every model after `parseRawModel` and returned from `enrichModels` must have a unique `upstreamModelId` and a unique `(publicModelId(model), kindForEndpoints(model.endpoints))` pair.
  - **Manual overrides, storage & errors**: manual model overrides shadow auto rows by `upstreamModelId` and never pass through providers. `ctx.kv` and `ctx.files` passed directly to hooks are the exact same plugin-scoped stores as on `setup(ctx)`. Missing/disabled providers, thrown errors, or malformed outputs fail the `/models` refresh loudly; referenced providers guard uninstall and breaking updates with `409 Conflict` (`inUse`).
- **Pricing & modality cheat-sheet**:
  - `@floway-dev/pricing`: `tokenBasePricing` and `tokenPricingEntry` take USD per 1,000,000 tokens and divide internally (never pre-wrap with `perMillionTokenRates`); `parseNonNegativeDecimalString` accepts decimal strings including scientific notation (`"2.5e-6"`) and rejects JS numbers, whitespace, or bare `".5"`/`"2."`.
  - `@floway-dev/upstream-shared`: set `generation` and call `reconcileGenerationForEndpoints(generation, endpoints)` ONLY when `model.kind === 'generation'` (never attach `generation` to embedding/transcription models).
- **Scoped server storage (`ctx.kv` & `ctx.files`)**: server plugins receive per-plugin isolated `ctx.kv` (`PluginKvStore`) and `ctx.files` (`PluginFileStore`) on `ctx` (`PluginServerContext` / `UpstreamPluginContext` / `CustomModelMetadataPluginContext`); browser plugins receive `PluginBaseContext` / `UpstreamWebPluginContext` without storage.
  - `ctx.kv` stores JSON-serializable values (`undefined`/functions/symbols throw `TypeError`; top-level `NaN`/`Infinity` throw `RangeError`) keyed by non-empty NUL-free strings (max 512 UTF-16 code units; `PLUGIN_STORAGE_MAX_KEY_LENGTH` is exported from `@floway-dev/plugin-sdk` for Node/SDK tooling and `import type` only, not runtime-imported in plugin bundles) with optimistic versioning (`version`) and optional `{ ttlMs }` (positive safe-integer ms with `now + ttlMs <= Number.MAX_SAFE_INTEGER`) via `get`, `set`, atomic `setIfAbsent` (treats expired-unswept keys as absent), `compareAndSet` (requires live entry matching `expectedVersion`), `increment` (defaults `delta = 1`; throws `TypeError` without mutating on non-numeric live value or overflow), `delete` (returns `true` only if a live entry existed), and `list({ prefix?, limit? })` (live entries sorted ascending by UTF-8 byte order with literal case-sensitive `prefix`). Omitting `ttlMs` clears any existing TTL on `set` and `compareAndSet`, while omitting `ttlMs` on `increment` preserves an existing live key's TTL (passing `{ ttlMs }` resets it).
  - `ctx.files` stores binary (`Uint8Array`) or UTF-8 string blobs (same key and `list` rules) with optional `{ contentType?, ttlMs? }` (`contentType` defaults to `text/plain; charset=utf-8` for strings and `application/octet-stream` for `Uint8Array`; omitting `ttlMs` clears any existing TTL) via `put`, `get`, `head` (metadata only), `delete`, and `list({ prefix?, limit? })`.
  - Capture `ctx.kv` / `ctx.files` in `setup(ctx)` (or use `ctx.kv` / `ctx.files` directly in `CustomModelMetadataContext` hooks) and invoke them inside runtime handlers, routes, or scheduled tasks: setup-time storage I/O is rejected in both dry-run preflight and live activation. Avoid calling `ctx.kv` or `ctx.files` inside per-chunk streaming loops; read or write storage once at request setup or stream completion. Expired entries are lazily hidden on read and periodically swept; uninstalling the plugin cascades removal of all its KV entries and stored files.
- **Web UI & i18n**: use `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`. UnoCSS generates `web/style.css` automatically, `.svg` imports inline automatically, and `src/web/locales/{en,zh-Hans}.ts` must stay structurally aligned. For namespaced upstream kinds (`<pluginId>:<slug>`), bind translations to the dedicated namespace via `createTypedTranslation<FlattenCatalog<typeof localeEn>>(upstreamVendorLocaleNamespace(kind))` and read local keys such as `t('editor.baseUrl')`.
- **Short description**: keep `description` in `floway.plugin.ts` very short (half a line to one line) because Floway renders `version | author | description` inline on each plugin card.

## CLI

```bash
floway-plugin init <dir> [--id ...] [--name ...] [--version ...] [--kind ...] [--display-name ...] [--url <url>] [--sdk-tarball <spec>] [--force]
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]  # syncs SDK + SKILL.md, prints ABI diff, runs tsc
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]
floway-plugin check [archive.flwplg]                                 # offline static audit & host ABI check (does not execute setup())
floway-plugin upload [archive.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]  # --dry-run executes server-side setup(ctx) preflight; upload installs/updates idempotently
```
