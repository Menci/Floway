---
name: floway-plugin
description: Build, validate, update SDK versions, and deploy Floway `.flwplg` upstream plugins with `@floway-dev/plugin-sdk`.
---

# Floway Plugin Development

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility without backwards-compatibility shims.**

## Workflow

1. **Prepare the SDK first (public, no credentials needed):**
   - Empty directory: fetch `<FLOWAY_URL>/api/plugins/sdk/meta.json` and `/api/plugins/sdk/tarballs/<filename>` into `.floway/`, verify SHA-256, and install `@floway-dev/plugin-sdk` + `typescript` immediately before asking questions.
   - Existing plugin workspace (`floway.plugin.ts` present): run `pnpm exec floway-plugin update-sdk --url <FLOWAY_URL>` first.
   - Unrelated files present: ask which subdirectory to create.
2. **Clarify requirements:** Ask what upstream/plugin to build (API/protocols, auth/config fields, model catalog mode, metadata). Do not ask for `FLOWAY_ADMIN_KEY` or deployment confirmation yet.
3. **Scaffold, implement, and verify locally:** Run `floway-plugin init`, write `FLOWAY_URL=<FLOWAY_URL>` to `.env` (leave `FLOWAY_ADMIN_KEY=` blank), implement the plugin, and pass `pnpm run typecheck`, `pnpm run build`, and `pnpm run check` with 0 errors.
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

## Rules

- **Web Standard APIs only**: never import `node:*` or `cloudflare:*` builtins; private npm packages are bundled automatically.
- **Two-level host module exposure (`standard` vs `internal`)**: inspect `node_modules/@floway-dev/plugin-sdk/tsconfig.json`, `HOST_SERVER_MODULE_LEVELS`, `HOST_WEB_MODULE_LEVELS`, and `host-compat.json` for whitelisted host modules and `.d.ts` APIs; non-whitelisted `@floway-dev/*` imports fail at build time.
  - **Prefer `standard` host modules first**: they represent the lower-friction plugin surface (`@floway-dev/pipeline`, `@floway-dev/protocols/*`, `@floway-dev/translate*`, `@floway-dev/upstream*`, `@floway-dev/pricing`, `@floway-dev/json-shared`, `@floway-dev/web-*`, `hono`, `zod`, `react`, etc.). **`standard` is NOT a stability or backwards-compatibility guarantee** — Floway core freely breaks any module without retaining legacy shims.
  - **Opt into `internal` host modules only when needed**: deeper host modules (`@floway-dev/gateway-repo`, `@floway-dev/gateway-runtime`, `@floway-dev/http`, `@floway-dev/platform`) churn more often with internal host refactors. To use any `internal` module, list every imported specifier explicitly in `internalHostModules.server` / `internalHostModules.web` in `floway.plugin.ts` (unused or undeclared `internal` entries fail `build`; undeclared `internal` imports also fail `check` and runtime loading), and isolate calls to `internal` modules behind a small adapter file in your plugin so future host updates are easy to adapt.
- **Namespaced contribution IDs**: third-party upstream kinds MUST be namespaced as `<pluginId>:<slug>` (for example, `acme.my-plugin:my-upstream`) so they never collide with future Floway built-ins or other plugins. Use a bare built-in slug ONLY when intentionally replacing an existing built-in upstream, paired with `overridesBuiltin: true`.
- **Scoped server storage (`ctx.kv` & `ctx.files`)**: server plugins receive per-plugin isolated `ctx.kv` (`PluginKvStore`) and `ctx.files` (`PluginFileStore`) on `ctx` (`ServerPluginContext` / `PluginServerContext` / `UpstreamPluginContext`); browser plugins receive `WebPluginContext` / `PluginBaseContext` / `UpstreamWebPluginContext` without storage.
  - `ctx.kv` stores JSON-serializable values (`undefined`/functions/symbols throw `TypeError`; top-level `NaN`/`Infinity` throw `RangeError`; serialized JSON capped at 1 MiB UTF-8 = `1_048_576` bytes, throwing `RangeError` if exceeded on `set`, `setIfAbsent`, and `compareAndSet`) keyed by non-empty NUL-free strings (max 512 UTF-16 code units; `PLUGIN_STORAGE_MAX_KEY_LENGTH`, `PLUGIN_STORAGE_DEFAULT_LIST_LIMIT`, `PLUGIN_STORAGE_MAX_LIST_LIMIT`, and `PLUGIN_KV_MAX_VALUE_BYTES` are exported from `@floway-dev/plugin-sdk` for Node/SDK tooling and `import type` only, not runtime-imported in plugin bundles) with optimistic versioning (`version`) and optional TTL (positive safe-integer `ttlMs` with `now + ttlMs <= Number.MAX_SAFE_INTEGER`):
    - `get(key)` / `set(key, value, { ttlMs? })` (full overwrite: omitting `ttlMs` sets `expiresAt = null`) / atomic `setIfAbsent(key, value, { ttlMs? })` (treats expired-unswept keys as absent) / `delete(key)` (returns `true` only if a live entry existed).
    - `compareAndSet(key, expectedVersion, value, { ttlMs?: number | null })`: requires a live entry matching `expectedVersion`; omitting `ttlMs` preserves the live entry's existing `expiresAt`, `{ ttlMs: null }` clears TTL (`expiresAt = null`), and a positive `ttlMs` resets `expiresAt = now + ttlMs`.
    - `increment(key, delta = 1, { ttlMs?, ttlMode?: 'reset' | 'create-only' })`: throws `TypeError` without mutating on non-numeric live value or overflow, and throws `TypeError` if `ttlMode` is passed without `ttlMs`. Omitting `ttlMs` preserves a live key's TTL (`null` on create); passing `ttlMs` with `ttlMode` omitted or `'reset'` resets TTL on both new/recreated and live keys; `ttlMode: 'create-only'` sets `expiresAt = now + ttlMs` only when creating a missing key or recreating an expired key and preserves an existing live key's TTL (use for atomic fixed-window counters).
    - `list({ prefix?, cursor?, limit? })`: returns `{ items, nextCursor }` sorted ascending by UTF-8 byte order (`BINARY`), with literal case-sensitive `prefix`, exclusive keyset `cursor` (`key > cursor`), and `limit` in `[1, 10_000]` (default `1_000`).
  - `ctx.files` stores binary (`Uint8Array`), UTF-8 string, or streaming (`ReadableStream<Uint8Array>`) blobs (same key validation and keyset-paginated `list({ prefix?, cursor?, limit? }) -> { items, nextCursor }` rules) with optional `{ contentType?, ttlMs? }` (`contentType` defaults to `text/plain; charset=utf-8` for strings and `application/octet-stream` for `Uint8Array` or `ReadableStream`; omitting `ttlMs` clears any existing TTL):
    - `put(key, data, options?)`, `putStream(key, body, options?)` (streams directly without buffering, counting `sizeBytes` on the fly and cleaning up orphaned blobs on stream abort or write failure), `head(key)` (metadata only), `delete(key)`.
    - `get(key, { range? })` and `getStream(key, { range? })` (streaming without buffering, returning `{ ...metadata, body }`): optional `range: { offset, length }` reads a byte slice while `sizeBytes` always reports the full stored file size.
  - Capture `ctx.kv` / `ctx.files` in `setup(ctx)` and invoke them inside runtime handlers, routes, or scheduled tasks: setup-time storage I/O is rejected in both dry-run preflight and live activation. Avoid calling `ctx.kv` or `ctx.files` inside per-chunk streaming loops; read or write storage once at request setup or stream completion. Expired entries are lazily hidden on read and periodically swept; uninstalling the plugin cascades removal of all its KV entries and stored files.
- **Web UI & i18n**: use `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`. UnoCSS generates `web/style.css` automatically, `.svg` imports inline automatically, and `src/web/locales/{en,zh-Hans}.ts` must stay structurally aligned. For namespaced upstream kinds (`<pluginId>:<slug>`), bind translations to the dedicated namespace via `createTypedTranslation<FlattenCatalog<typeof localeEn>>(upstreamVendorLocaleNamespace(kind))` and read local keys such as `t('editor.baseUrl')`.
- **Localized manifest text (`PluginLocalizedText`) & short description**: `name`, `description`, and `contributions.upstreams[].displayName` in `floway.plugin.ts` accept either a non-empty plain string or an inline BCP-47 locale map (`{ en: '...', 'zh-Hans': '...' }`, requiring a non-empty `en` fallback). Prefer `{ en, 'zh-Hans' }` maps for descriptive UI copy (especially `description` and translated plugin or upstream labels), while plain strings remain ideal for proper nouns and brand names. Keep `description` very short (half a line to one line) because Floway renders `version | author | description` inline on each plugin card.

## CLI

```bash
floway-plugin init <dir> [--id ...] [--name ...] [--version ...] [--kind ...] [--display-name ...] [--url <url>] [--sdk-tarball <spec>] [--force]
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]  # syncs SDK + SKILL.md, prints ABI diff, runs tsc
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]
floway-plugin check [archive.flwplg]                                 # offline static audit & host ABI check
floway-plugin upload [archive.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]  # server-side validate or idempotent install/update
```
