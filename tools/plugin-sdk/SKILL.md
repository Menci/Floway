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
- **Scoped server storage (`ctx.kv` & `ctx.files`)**: server plugins receive per-plugin isolated `ctx.kv` (`PluginKvStore`) and `ctx.files` (`PluginFileStore`) on `ctx` (`PluginServerContext` / `UpstreamPluginContext`); browser plugins receive `PluginBaseContext` / `UpstreamWebPluginContext` without storage.
  - `ctx.kv` stores JSON-serializable values keyed by non-empty NUL-free strings (max 512 chars) with optimistic versioning (`version`) and optional `{ ttlMs }` (positive integer ms) via `get`, `set`, atomic `setIfAbsent` / `compareAndSet` / `increment` (omitting `ttlMs` on `increment` preserves an existing live key's TTL), `delete`, and `list({ prefix?, limit? })`.
  - `ctx.files` stores binary (`Uint8Array`) or UTF-8 string blobs (same key rules) with optional `{ contentType?, ttlMs? }` (`contentType` defaults to `text/plain; charset=utf-8` for strings and `application/octet-stream` for `Uint8Array`) via `put`, `get`, `head`, `delete`, and `list({ prefix?, limit? })`.
  - Capture `ctx.kv` / `ctx.files` in `setup(ctx)` and invoke them inside runtime handlers, routes, or scheduled tasks (dry-run preflight rejects eager storage I/O inside `setup(ctx)`). Expired entries are lazily hidden on read and periodically swept; uninstalling the plugin cascades removal of all its KV entries and stored files.
- **Control-plane extension routes (`contributions.controlRoutes`)**: server plugins can expose custom authenticated HTTP APIs under `/api/plugins/<pluginId>/ext` and `/api/plugins/<pluginId>/ext/*` by declaring `contributions.controlRoutes` (`{ auth?: 'admin' | 'authenticated' }`, defaulting to `'admin'` — unauthenticated routes are not supported; requires a `server` entry) and calling `ctx.registerControlRoutes(() => new Hono()...)` once during `setup(ctx)` (`ControlRoutesPluginContext`).
  - Standard-tier plugins only need `hono` (`ctx.registerControlRoutes(() => new Hono().get('/status', c => c.json(...)))`); plugins that inspect Floway auth variables (`c.get('user')`, etc.) may also type the sub-app with `AuthVars` (requires opting into `@floway-dev/gateway-runtime` under `internalHostModules.server`).
  - Host auth runs BEFORE lazy plugin activation: `'admin'` requires direct admin auth (dashboard session or `x-floway-admin-key`, rejecting non-admins and API-key-authenticated admins with `403`); `'authenticated'` allows any authenticated control-plane user. Base path `/api/plugins/<pluginId>/ext` is stripped so `/` matches both `/ext` and `/ext/`, and `/items` matches `/ext/items`.
- **Detail-page UI panel (`contributions.panel`)**: web plugins can render a custom section on their plugin detail page (`/dashboard/admin/plugins/<pluginId>`) by declaring `contributions.panel` (`{ title?: string }`; requires a `web` entry) and calling `ctx.registerPanel(Component)` once during `setup(ctx)` (`PanelWebPluginContext`).
  - The host passes narrow `PluginPanelProps`: `{ pluginId, apiBase, fetch, t }`, where `apiBase` is `/api/plugins/<encodedPluginId>/ext`, `fetch` attaches the active dashboard session header (`x-floway-session`), and `t` resolves keys from the plugin's isolated locale namespace (`plugin:<pluginId>`).
  - The panel renders directly inside Floway's Windows 11 Settings page stack (`SETTINGS_PAGE_CLASS`) wrapped in a host error boundary — emit `SettingsCard` / `SettingsExpander` rows or `Panel` blocks from `@floway-dev/web-ui` directly rather than duplicating outer page chrome.
- **Web UI & i18n**: use `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`. UnoCSS generates `web/style.css` automatically, `.svg` imports inline automatically, and `src/web/locales/{en,zh-Hans}.ts` must stay structurally aligned. For namespaced upstream kinds (`<pluginId>:<slug>`), bind translations to the dedicated namespace via `createTypedTranslation<FlattenCatalog<typeof localeEn>>(upstreamVendorLocaleNamespace(kind))` and read local keys such as `t('editor.baseUrl')`. Panel components receive a plugin-scoped `t` prop bound to `plugin:<pluginId>` directly.
- **Short description**: keep `description` in `floway.plugin.ts` very short (half a line to one line) because Floway renders `version | author | description` inline on each plugin card.

## CLI

```bash
floway-plugin init <dir> [--id ...] [--name ...] [--version ...] [--kind ...] [--display-name ...] [--url <url>] [--sdk-tarball <spec>] [--force]
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]  # syncs SDK + SKILL.md, prints ABI diff, runs tsc
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]
floway-plugin check [archive.flwplg]                                 # offline static audit & host ABI check
floway-plugin upload [archive.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]  # server-side validate or idempotent install/update
```
