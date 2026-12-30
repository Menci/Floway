---
name: floway-plugin
description: Build, validate, update SDK versions, and deploy Floway `.flwplg` plugins (upstreams, custom model metadata enrichers, models catalog transforms/formatters, data-plane pipeline stages, scheduled jobs, control-plane routes, and detail panels) with `@floway-dev/plugin-sdk`.
---

# Floway Plugin Development

> **Plugins ALWAYS adapt to the host; the host may freely break plugin compatibility without backwards-compatibility shims.**

## Workflow

1. **Prepare the SDK first (public, no credentials needed):**
   - Empty directory: fetch `<FLOWAY_URL>/api/plugins/sdk/meta.json` and `/api/plugins/sdk/tarballs/<filename>` into `.floway/`, verify SHA-256, and install `@floway-dev/plugin-sdk` + `typescript` immediately before asking questions.
   - Existing plugin workspace (`floway.plugin.ts` present): run `pnpm exec floway-plugin update-sdk --url <FLOWAY_URL>` first.
   - Unrelated files present: ask which subdirectory to create.
2. **Clarify requirements:** Ask what kind of plugin to build:
   - **Upstream plugin** (`contributions.upstreams`): API/protocols, auth/config fields, upstream model discovery (`catalogMode`), dashboard UI, and metadata.
   - **Custom model metadata plugin** (`contributions.customModelMetadata`): server-only enricher for `custom` upstream `/models` discovery (raw `/models` fields, limits/modalities/pricing, KV caching).
   - **Models catalog plugin** (`contributions.modelsCatalog`): data-plane model transformation (filtering, reordering, or modifying metadata) and/or custom response formatting (server-only; omit `web` when no dashboard UI is needed).
   - **Pipeline stage plugin** (`contributions.pipelineStages`): data-plane HTTP request/response hooks at named anchors (`before-read-body`, `after-parse`, `after-routing`, `per-attempt`), target routes, payload/candidate/header mutations, body limits, or error short-circuits (server-only; `web` optional).
   - **Scheduled jobs plugin** (`contributions.scheduledJobs`): interval-based background jobs, job IDs, intervals, and KV/file persistence (server-only; `web` optional).
   - **Control-plane routes & detail panel plugin** (`contributions.controlRoutes` / `contributions.panel`): custom authenticated HTTP endpoints under `/api/plugins/<pluginId>/ext/*`, `ctx.kv` / `ctx.files` storage, and optional detail-page UI panel.
   - **Combined plugin**: declares any combination of contributions and types `setup(ctx: ServerPluginContext<...>)` / `setup(ctx: WebPluginContext<...>)`.
   Do not ask for `FLOWAY_ADMIN_KEY` or deployment confirmation yet.
3. **Scaffold, implement, and verify locally:** Run `floway-plugin init` (currently scaffolds an upstream starter template — for non-upstream plugins, replace the generated `floway.plugin.ts` and `src/` files or author a minimal project), write `FLOWAY_URL=<FLOWAY_URL>` to `.env` (leave `FLOWAY_ADMIN_KEY=` blank), implement the plugin, and pass `pnpm run typecheck`, `pnpm run build`, and `pnpm run check` with 0 errors.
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

Once plugin details are known (for upstream plugins or a full scaffold):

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
  name: { en: 'Acme Metadata', 'zh-Hans': 'Acme 元数据' },
  version: '0.1.0',
  description: 'Enriches Acme custom upstream model metadata and pricing',
  contributions: {
    customModelMetadata: {},
  },
  server: { entry: './src/server/index.ts' },
});
```

```ts
// src/server/index.ts (ONLY `import type` from '@floway-dev/plugin-sdk' here)
import type {
  CustomModelMetadataEnricher,
  ServerPluginContext,
} from '@floway-dev/plugin-sdk';
import { parseNonNegativeDecimalString, tokenBasePricing } from '@floway-dev/pricing';
import { isRecord, reconcileGenerationForEndpoints } from '@floway-dev/upstream-shared';

const enrichCatalog: CustomModelMetadataEnricher = async (entries, ctx) => {
  const cached = await ctx.kv.get<Record<string, string>>(`names:${ctx.upstreamId}`);
  return entries.map(({ model, rawItem }) => {
    const prompt = isRecord(rawItem) && typeof rawItem.prompt_per_1m === 'string'
      ? parseNonNegativeDecimalString(rawItem.prompt_per_1m, 'prompt_per_1m')
      : undefined;
    const generation = model.kind === 'generation'
      ? reconcileGenerationForEndpoints(
          { ...model.generation, modalities: { input: ['text', 'image'], output: ['text'] } },
          model.endpoints,
        )
      : undefined;
    const cachedName = cached?.value[model.upstreamModelId];
    return {
      ...model,
      ...(cachedName !== undefined ? { display_name: cachedName } : {}),
      ...(prompt !== undefined ? { pricing: tokenBasePricing({ input_tokens: prompt }) } : {}),
      ...(generation !== undefined ? { generation } : {}),
    };
  });
};

export const setup = (ctx: ServerPluginContext): void => {
  ctx.registerCustomModelMetadata(enrichCatalog);
};
```

## Rules

- **Named `setup` export convention**: every entry module (`src/server/index.ts`, `src/web/index.tsx`) MUST export a named `setup` function (`export const setup = (ctx) => { ... }` or `export function setup(ctx) { ... }`), NOT `export default { setup }`. Missing named `setup` exports fail `floway-plugin build`, `floway-plugin check`, and upload validation.
- **`@floway-dev/plugin-sdk` is config-time / type-only in plugin code**: import runtime helpers (`defineFlowayPlugin`, `HOST_*_MODULE_LEVELS`, `DATA_PLANE_PIPELINE_ROUTE_KEYS`, `PIPELINE_STAGE_ANCHORS`) ONLY in `floway.plugin.ts`. Inside `src/server/*` and `src/web/*`, use `import type { ... } from '@floway-dev/plugin-sdk'` exclusively — value imports from `@floway-dev/plugin-sdk` are rejected at build time.
- **Web Standard APIs only**: never import `node:*` or `cloudflare:*` builtins; private npm packages are bundled automatically. Avoid tight character-by-character loops or per-chunk storage calls in server code because Cloudflare Workers executes plugin server bundles inside `sval`.
- **Two-level host module exposure (`standard` vs `internal`)**: inspect `node_modules/@floway-dev/plugin-sdk/tsconfig.json`, `HOST_SERVER_MODULE_LEVELS`, `HOST_WEB_MODULE_LEVELS`, and `host-compat.json` for whitelisted host modules and `.d.ts` APIs; non-whitelisted `@floway-dev/*` imports fail at build time.
  - **Prefer `standard` host modules first**: they represent the lower-friction plugin surface (`@floway-dev/pipeline`, `@floway-dev/gateway-data-plane/pipeline-stages`, `@floway-dev/protocols/*`, `@floway-dev/translate*`, `@floway-dev/upstream*`, `@floway-dev/pricing`, `@floway-dev/json-shared`, `@floway-dev/plugin-contracts`, `@floway-dev/web-*`, `hono`, `hono/client`, `zod`, `react`, etc.). **`standard` is NOT a stability or backwards-compatibility guarantee** — Floway core freely breaks any module without retaining legacy shims.
  - **Opt into `internal` host modules only when needed**: deeper host modules (`@floway-dev/gateway-repo`, `@floway-dev/gateway-runtime`, `@floway-dev/http`, `@floway-dev/platform`) churn more often with internal host refactors. To use any `internal` module at runtime, list every imported specifier explicitly in `internalHostModules.server` / `internalHostModules.web` in `floway.plugin.ts` (unused or undeclared `internal` entries fail `build`; undeclared `internal` imports also fail `check` and runtime loading), and isolate calls to `internal` modules behind a small adapter file in your plugin so future host updates are easy to adapt.
- **Namespaced contribution IDs**: third-party upstream kinds, models catalog contribution IDs, pipeline stage IDs, and scheduled job IDs MUST be namespaced as `<pluginId>:<slug>` (for example, `acme.my-plugin:my-upstream`, `acme.catalog-curator:tenant-transform`, `acme.my-plugin:body-limit`, or `acme.my-plugin:sync`) so they never collide with future Floway built-ins or other plugins. Use a bare built-in slug ONLY for `contributions.upstreams` when intentionally replacing an existing built-in upstream, paired with `overridesBuiltin: true`.
- **Custom upstream model metadata enricher (`contributions.customModelMetadata`)**:
  - Singleton per plugin: declare `contributions.customModelMetadata: {}` (requires a `server` entry; operators select the plugin by its `id` / localized `name`) and register the enricher once in `setup(ctx: ServerPluginContext)` via `ctx.registerCustomModelMetadata(enricher)`.
  - **Execution order & shape**: plugins attached on a `custom` upstream (`config.metadataProviders`, an ordered list of plugin IDs) execute sequentially in declared order. Each `CustomModelMetadataEnricher` receives `(entries: readonly CustomModelMetadataEntry[], ctx: CustomModelMetadataContext)` and returns `readonly UpstreamModelConfig[] | Promise<readonly UpstreamModelConfig[]>`. Each entry contains a cloned normalized `model` plus transient `rawItem` (the original `/models` JSON item, or `undefined` for models synthesized by an earlier enricher; never persisted on catalog models).
  - **Uniqueness, cancellation & errors**: every returned model must have a unique `upstreamModelId` and a unique `(publicModelId(model), kindForEndpoints(model.endpoints))` pair. Manual model overrides shadow auto rows by `upstreamModelId` and never pass through enrichers. `ctx` extends `PluginServerContext` (`pluginId`, `kv`, `files`) with `upstreamId`, `baseUrl`, `authStyle`, and `signal: AbortSignal` (pass `ctx.signal` to any outbound `fetch` calls). Disabled or missing plugins fail refresh loudly (`409 Conflict` on `/list-models`), thrown errors or malformed outputs fail the refresh, and referenced plugins guard uninstall and breaking updates removing `contributions.customModelMetadata` with `409 Conflict` (`inUse`).
- **Pricing & modality cheat-sheet**:
  - `@floway-dev/pricing`: `tokenBasePricing` and `tokenPricingEntry` take USD per 1,000,000 tokens and divide internally (never pre-wrap with `perMillionTokenRates`); `parseNonNegativeDecimalString` accepts decimal strings including scientific notation (`"2.5e-6"`) and rejects JS numbers, whitespace, or bare `".5"`/`"2."`.
  - `@floway-dev/upstream-shared`: set `generation` and call `reconcileGenerationForEndpoints(generation, endpoints)` ONLY when `model.kind === 'generation'` (never attach `generation` to embedding/transcription models).
- **Models catalog contributions (`contributions.modelsCatalog`)**: distinct from an upstream provider's `catalogMode`. Server plugins may declare non-empty `contributions.modelsCatalog.transforms` and/or `contributions.modelsCatalog.formatters` (requires `server`, `web` may be omitted; each entry is `{ id: '<pluginId>:<slug>', order?: number }` with integer `order`, default `0`, ties broken lexicographically by `id`) and register matching handlers in `setup(ctx: ModelsCatalogPluginContext)` (or `ServerPluginContext` when also registering upstreams, pipeline stages, scheduled jobs, or control routes) via `ctx.registerModelsTransform(id, transform)` and `ctx.registerModelsFormatter(id, formatter)`:
  - **Transform routes (6 data-plane routes; NOT `/api/models`)**: `GET /v1/models`, `GET /models`, `GET /v1beta/models`, `GET /azure-api.codex/models`, `GET /v1beta/models/:modelId`, and `GET /v1/models/:modelId`. Dashboard control-plane `GET /api/models` is unaffected.
  - **Formatter routes (4 list routes only; NOT `:modelId`)**: `GET /v1/models`, `GET /models`, `GET /v1beta/models`, and `GET /azure-api.codex/models`. Single-model routes (`:modelId`) run transforms only.
  - **Execution order & `ModelsCatalogEntry` handoff**: formatters are tested in `(order, id)` order ahead of built-in formatters (Gemini, Codex, Pi, OMP, TypeSafe, Claude Code, and the default OpenAI/Anthropic superset, which run as ordinary lower-priority built-in formatters); `match(ctx)` MUST return a synchronous `boolean` (non-boolean returns, including `async match()`, throw). The catalog is loaded once into `ModelsCatalogEntry` rows (`{ model: Readonly<PublicModel>, contributions: readonly ModelsCatalogContribution[] }`, where each contribution carries `{ upstream: CatalogUpstreamMeta, model: Readonly<UpstreamModel> }` — for real models, every contributing upstream row; for aliases, the flattened narrowed caller-reachable target contributions; empty `[]` for synthetic entries added by a transform). Transforms run sequentially in `(order, id)` order over `readonly ModelsCatalogEntry[]` and may filter, reorder, transform `entry.model`, or synthesize new entries with `contributions: []`. The single winning formatter receives the transformed `readonly ModelsCatalogEntry[]` directly (`format(entries, ctx)`) and may apply client-specific filtering or read `entry.contributions` just like built-in Gemini and Codex formatters.
  - **Verbatim `Response` passthrough**: the winning formatter's returned `Response` (status, headers, body) is returned verbatim to the caller; non-`Response` returns throw.
  - **Error propagation**: transform and formatter failures propagate as HTTP `502` (Gemini `UNAVAILABLE` envelope on `:modelId` routes and for Gemini clients on list routes; `internal_error` debug envelope for Pi/OMP clients on list routes; `api_error` JSON envelope for all other list callers). A single-model lookup (`:modelId`) whose model was removed by a transform returns HTTP `404` (`NOT_FOUND`).
  - **Scoped storage, `AbortSignal`, credential scrubbing & per-call isolation**: `ModelsCatalogRequestContext` extends `PluginServerContext` (`pluginId`, `kv`, `files`) and adds `signal: AbortSignal` (forwarded from the incoming HTTP request), so standalone transform and formatter functions can access per-plugin `ctx.kv` / `ctx.files` and observe request cancellation without manual closure capture in `setup(ctx)`. `ctx.user` (`ModelsCatalogUser`) and `ctx.apiKey` (`ModelsCatalogApiKey`) are frozen public DTOs containing only non-secret identity and scope fields (`id`, `username`, `email`, `isAdmin`; `id`, `name`, `upstreamIds`). Auth/sensitive headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `api-key`, `x-api-key`, `x-goog-api-key`, `x-floway-admin-key`, `x-floway-session`) and the `?key=` query parameter are stripped. Each invocation (`formatter.match`, each `transform`, `formatter.format`) receives its owning plugin's bound `PluginServerContext` plus a fresh `Headers` and `URL` clone so mutations cannot leak downstream.
  - **`ModelsCatalogEntry` immutability**: transforms and formatters receive frozen `readonly ModelsCatalogEntry[]` (including frozen `entry.model` and `entry.contributions`). Clone `entry`, `entry.model`, and any nested object (such as `limits`, `endpoints`, `pricing`, or `aliasedFrom`) before editing.
- **Scoped server storage (`ctx.kv` & `ctx.files`)**: server plugins receive per-plugin isolated `ctx.kv` (`PluginKvStore`) and `ctx.files` (`PluginFileStore`) on `ctx` (`ServerPluginContext` / `PluginServerContext` / `UpstreamPluginContext` / `ModelsCatalogPluginContext` / `PipelineStagePluginContext` / `CustomModelMetadataContext`, on `ModelsCatalogRequestContext` in catalog transforms/formatters, and on `ScheduledJobRunContext` in job handlers); browser plugins receive `WebPluginContext` / `PluginBaseContext` / `UpstreamWebPluginContext` without storage.
  - `ctx.kv` stores JSON-serializable values (`undefined`/functions/symbols throw `TypeError`; top-level `NaN`/`Infinity` throw `RangeError`; serialized JSON capped at 1 MiB UTF-8 = `1_048_576` bytes, throwing `RangeError` if exceeded on `set`, `setIfAbsent`, and `compareAndSet`) keyed by non-empty NUL-free strings (max 512 UTF-16 code units; `PLUGIN_STORAGE_MAX_KEY_LENGTH`, `PLUGIN_STORAGE_DEFAULT_LIST_LIMIT`, `PLUGIN_STORAGE_MAX_LIST_LIMIT`, and `PLUGIN_KV_MAX_VALUE_BYTES` are exported from `@floway-dev/plugin-sdk` for Node/SDK tooling and `import type` only, not runtime-imported in plugin bundles) with optimistic versioning (`version`) and optional TTL (positive safe-integer `ttlMs` with `now + ttlMs <= Number.MAX_SAFE_INTEGER`):
    - `get(key)` / `set(key, value, { ttlMs? })` (full overwrite: omitting `ttlMs` sets `expiresAt = null`) / atomic `setIfAbsent(key, value, { ttlMs? })` (treats expired-unswept keys as absent) / `delete(key)` (returns `true` only if a live entry existed).
    - `compareAndSet(key, expectedVersion, value, { ttlMs?: number | null })`: requires a live entry matching `expectedVersion`; omitting `ttlMs` preserves the live entry's existing `expiresAt`, `{ ttlMs: null }` clears TTL (`expiresAt = null`), and a positive `ttlMs` resets `expiresAt = now + ttlMs`.
    - `increment(key, delta = 1, { ttlMs?, ttlMode?: 'reset' | 'create-only' })`: throws `TypeError` without mutating on non-numeric live value or overflow, and throws `TypeError` if `ttlMode` is passed without `ttlMs`. Omitting `ttlMs` preserves a live key's TTL (`null` on create); passing `ttlMs` with `ttlMode` omitted or `'reset'` resets TTL on both new/recreated and live keys; `ttlMode: 'create-only'` sets `expiresAt = now + ttlMs` only when creating a missing key or recreating an expired key and preserves an existing live key's TTL (use for atomic fixed-window counters).
    - `list({ prefix?, cursor?, limit? })`: returns `{ items, nextCursor }` sorted ascending by UTF-8 byte order (`BINARY`), with literal case-sensitive `prefix`, exclusive keyset `cursor` (`key > cursor`), and `limit` in `[1, 10_000]` (default `1_000`).
  - `ctx.files` stores binary (`Uint8Array`), UTF-8 string, or streaming (`ReadableStream<Uint8Array>`) blobs (same key validation and keyset-paginated `list({ prefix?, cursor?, limit? }) -> { items, nextCursor }` rules) with optional `{ contentType?, ttlMs? }` (`contentType` defaults to `text/plain; charset=utf-8` for strings and `application/octet-stream` for `Uint8Array` or `ReadableStream`; omitting `ttlMs` clears any existing TTL):
    - `put(key, data, options?)`, `putStream(key, body, options?)` (streams directly without buffering, counting `sizeBytes` on the fly and cleaning up orphaned blobs on stream abort or write failure), `head(key)` (metadata only), `delete(key)`.
    - `get(key, { range? })` and `getStream(key, { range? })` (streaming without buffering, returning `{ ...metadata, body }`): optional `range: { offset, length }` reads a byte slice while `sizeBytes` always reports the full stored file size.
  - `runCtx.kv` / `runCtx.files` on `ScheduledJobRunContext`, `reqCtx.kv` / `reqCtx.files` on `ModelsCatalogRequestContext`, `ctx.kv` / `ctx.files` on `CustomModelMetadataContext`, and `ctx.kv` / `ctx.files` in `setup(ctx)` access the exact same plugin-scoped stores: scheduled jobs, models catalog handlers, and metadata enrichers receive them directly on their per-invocation contexts, whereas upstream handlers, pipeline stages, and routes capture them in `setup(ctx)` and invoke them inside runtime handlers or routes — setup-time storage I/O is rejected in both dry-run preflight and live activation. Avoid calling `ctx.kv` or `ctx.files` inside per-chunk streaming loops; read or write storage once at request setup or stream completion. Expired entries are lazily hidden on read and periodically swept; uninstalling the plugin cascades removal of all its KV entries and stored files.
- **Data-plane pipeline stage contributions (`contributions.pipelineStages`)**:
  - Declare each stage in `contributions.pipelineStages` (non-empty array, requires a `server` entry) with `{ id: '<pluginId>:<slug>', anchor, routes?, order? }` (`order` is an integer defaulting to `0`; ties break lexicographically by `id`; omitting `routes` targets all HTTP data-plane routes in `DATA_PLANE_PIPELINE_ROUTE_KEYS`).
  - Register each stage inside server `setup(ctx: ServerPluginContext)` (or `PipelineStagePluginContext`, both of which include `ctx.kv`, `ctx.files`, and `ctx.registerPipelineStage`) via `ctx.registerPipelineStage(id, step)`.
  - Author stages directly with `defineStep(...)` from `@floway-dev/pipeline`. Declare `services: service<GatewayServices>()` whenever reading `scope.services` (do not declare `services.provides`). Types and helpers live in `@floway-dev/gateway-data-plane/pipeline-stages`.
  - **Per-request private state across anchors**: store private state shared across stages (including across internal-branch routes such as `geminiGenerateContent` and `alphaSearch`) in a module-private `new WeakMap<GatewayAuth, MyState>()` keyed by `scope.services.auth`. Each HTTP request receives a distinct `GatewayAuth` reference, so entries stay request-isolated and are garbage-collected automatically when the request ends.
  - **Protocol-agnostic error short-circuiting**:
    - Both `gatewayHttpError(status, message, headers?)` (for `before-read-body` and `after-parse`, short-circuiting `'inbound.http.response'`) and `gatewayOperationError(status, message, headers?)` (for `after-routing` and `per-attempt`, short-circuiting `'response'`) from `@floway-dev/gateway-data-plane/pipeline-stages` wrap `(status, message, headers)` into each route's native non-JSON error envelope (`wrapNonJson`: OpenAI JSON, OpenAI Responses JSON, Anthropic JSON, Gemini Google RPC JSON, Cohere/Jina/Voyage JSON, etc.).
    - Return `{ 'inbound.http.response': gatewayHttpError(status, message, headers) }` at `before-read-body` / `after-parse` (`hosts/http.ts` renders it through the active route's `renderHostError`) or `{ response: gatewayOperationError(status, message, headers) }` at `after-routing` / `per-attempt` (`encode-protocol-response` renders it automatically).
    - Route-specific stages needing vendor-specific fields (`code`, `param`, `details`, etc.) can construct concrete payloads directly with `jsonErrorHttpResponse(status, body, headers)` (at `before-read-body` / `after-parse`) or `protocolError(status, body, headers)` (at `after-routing` / `per-attempt`).
  - **4 named anchors**:
    - `before-read-body`: runs immediately before inbound body reading; has `inbound.http.{url,method,headers,raw}` (declare `inbound.http.raw` in `needs`, NOT `consumes`, because built-in `read-http-request` consumes it) and may provide `inbound.http.maxBodyBytes` (enforced on both declared `Content-Length` and streamed bytes with HTTP 413) or short-circuit with `inbound.http.response` (always call `if (req['inbound.http.raw'] !== null) scope.discard(req['inbound.http.raw'])` before short-circuiting). When updating response headers on `inbound.http.response`, ALWAYS use `withInboundHttpResponseHeaders(response, nextHeaders)` or `inboundHttpResponseValue(head, body)` — never shallow-spread `InboundHttpResponseValue`, because streamed responses carry linear stream custody via `carryResources`.
    - `after-parse`: runs immediately after route `parse-http` and before routing; has parsed `payload`, `inbound.http.headers`, and `modelId` (except `alphaSearch`, where `modelId` is absent). On `geminiGenerateContent`, `after-parse` splices into both the `generate` and `countTokens` branches (`stream` is absent on `countTokens`). May rewrite request slots or short-circuit with `inbound.http.response`.
    - `after-routing`: runs after candidate routing/filtering and before the failover loop (on `alphaSearch`, only on the passthrough branch, not local search); has `inbound.http.headers`, `payload`, and `candidates` (`readonly GatewayModelCandidate[]`) and may reorder or filter candidates (keep `candidates` non-empty when calling `scope.next`) or short-circuit with `response` (`gatewayOperationError(...)` or `protocolError(...)`, typed as `InboundProtocolResponse`).
    - `per-attempt`: runs inside the failover loop for each candidate attempt (on `alphaSearch`, only on the passthrough branch); has `candidate`, `upstream`, `model`, `payload`, and `inbound.http.headers`. Mutations to `inbound.http.headers` at `per-attempt` propagate to downstream route stages (such as `answer-claude-code-probe`) and to any upstream pipeline that declares `inbound.http.headers` (such as `custom` via operator-configured `ingressHeadersRules`, `claude-code`, and `chatgpt` via their header allowlists/context stages); outbound upstream request headers remain owned by each upstream's pipeline. Short-circuiting `per-attempt` with `response` (`gatewayOperationError(...)` or `protocolError(...)`) triggers failover to the next candidate.
  - **Canonical `defineStep` and server entrypoint pattern**:
    - `required<T>()` and `optional<T>()` are function calls requiring an explicit type argument; preserve passthrough brands by spreading `...req` into `scope.next(...)` and `...res` when returning responses; destructure every `consumes` key out before forwarding; under `exactOptionalPropertyTypes: true`, omit optional provided keys instead of setting `undefined`; log through `scope.log.{debug,info,warn,error}`.

```ts
import {
  gatewayHttpError,
  withInboundHttpResponseHeaders,
  type GatewayAuth,
  type GatewayRequest,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '@floway-dev/gateway-data-plane/pipeline-stages';
import {
  defineStep,
  getHeader,
  optional,
  required,
  service,
  setHeader,
} from '@floway-dev/pipeline';
import type { ServerPluginContext } from '@floway-dev/plugin-sdk';

const requestTags = new WeakMap<GatewayAuth, { attemptTag?: string }>();

const guardStep = defineStep({
  name: 'acme.my-plugin:guard',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<GatewayRequest['inbound.http.headers']>(),
      'inbound.http.raw': required<GatewayRequest['inbound.http.raw']>(),
    },
    provides: { 'inbound.http.maxBodyBytes': optional<number>() },
  },
  response: {
    needs: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
    provides: { 'inbound.http.response': required<InboundHttpResponseValue>() },
  },
  shortCircuit: { 'inbound.http.response': required<InboundHttpResponseValue>() },
  execute: async (req, scope) => {
    if (getHeader(req['inbound.http.headers'], 'x-block') === 'true') {
      if (req['inbound.http.raw'] !== null) scope.discard(req['inbound.http.raw']);
      scope.log.info('Blocked request');
      return { 'inbound.http.response': gatewayHttpError(403, 'Blocked.') };
    }
    const strict = getHeader(req['inbound.http.headers'], 'x-strict') === 'true';
    const res = await scope.next(strict ? { ...req, 'inbound.http.maxBodyBytes': 65_536 } : req);
    const tag = requestTags.get(scope.services.auth)?.attemptTag;
    if (tag === undefined) return res;
    const inner = res['inbound.http.response'];
    return {
      ...res,
      'inbound.http.response': withInboundHttpResponseHeaders(
        inner,
        setHeader(inner.head.headers, 'x-attempt-tag', tag),
      ),
    };
  },
});

export const setup = (ctx: ServerPluginContext): void => {
  ctx.registerPipelineStage('acme.my-plugin:guard', guardStep);
};
```

  - **Offline `check` vs server-side `upload --dry-run`**: `floway-plugin check` runs offline and verifies archive structure, manifest schema, `internalHostModules`, and host symbol ABI hashes. It does **not** run `setup()` or compile data-plane graphs. Run `floway-plugin upload --dry-run` against a running Floway instance to execute `setup()`, verify stage registration, standalone & merged route `compose()`/`compile()`, and surface any `CONTRIBUTION_ACTIVATION_FAILED` errors without mutating live pipelines.
- **Scheduled jobs (`contributions.scheduledJobs`)**: declare one or more interval-based background jobs under `contributions.scheduledJobs` as `{ id: '<pluginId>:<slug>', intervalMs }` (requires a `server` entry; `web` is optional for server-only plugins; `intervalMs` must be a positive safe integer). Register every declared job inside `export const setup = (ctx: ServerPluginContext): void => ...` (or `ServerPluginContext<AnyUpstreamControlPlaneRegistration>` when also contributing upstreams) via `ctx.registerScheduledJob(id, handler)`.
  - Import `@floway-dev/plugin-sdk` at runtime only in `floway.plugin.ts` (for `defineFlowayPlugin`); inside `src/server/**`, import `@floway-dev/plugin-sdk` strictly with `import type` (it is not a runtime host module).
  - Each `PluginScheduledJobHandler` receives `ScheduledJobRunContext` (extending `PluginServerContext`: `{ pluginId, kv, files, signal, runtimeLocation }`):
    - **Lock window & abort semantics**: the host claims each due job with a 5-minute lock window and a per-claim fencing token. Exceeding the 5-minute lock window aborts `signal`, settles that job's execution, records the lock-timeout error in `last_error`, and advances `last_run_at` whether the handler returns early on `signal.aborted` or throws, allowing remaining due jobs in the tick to proceed.
    - **`runtimeLocation`**: Cloudflare PoP IATA code (for example, `'SJC'`), Node `RUNTIME_LOCATION` (default `'LOCAL'`), or `null` when unavailable.
    - **Tick cadence & atomicity**: host maintenance ticks approximately every 1 minute on both Node and Cloudflare (`* * * * *`). Persisted `last_run_at` and lock fencing prevent concurrent double execution and skip non-due jobs without activating lazy plugins on Workers. Failures record `last_error` and still advance `last_run_at` so failing jobs wait their `intervalMs` without blocking other jobs. Updating a plugin prunes removed job IDs; uninstalling deletes all persisted job state.
    - **Observability & preflight**: `console.*` logs go to host output. Run `floway-plugin upload --dry-run` against a running server to validate job registration parity against `contributions.scheduledJobs` and confirm `setup(ctx)` performs no eager storage I/O.

  Minimal server-only scheduled-jobs plugin:

  ```ts
  // floway.plugin.ts
  import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

  export default defineFlowayPlugin({
    id: 'acme.snapshot-cron',
    name: 'Acme Snapshot Cron',
    version: '0.1.0',
    description: {
      en: 'Periodically rolls up KV events into JSON digests.',
      'zh-Hans': '定时将 KV 事件汇总为 JSON 摘要。',
    },
    contributions: {
      scheduledJobs: [
        { id: 'acme.snapshot-cron:rollup', intervalMs: 600_000 },
      ],
    },
    server: { entry: './src/server/index.ts' },
  });
  ```

  ```ts
  // src/server/index.ts
  import type { ScheduledJobRunContext, ServerPluginContext } from '@floway-dev/plugin-sdk';

  const runRollup = async (runCtx: ScheduledJobRunContext): Promise<void> => {
    if (runCtx.signal.aborted) return;
    const count = await runCtx.kv.increment('stats:runs', 1);
    await runCtx.files.put('digests/latest.json', JSON.stringify({
      pluginId: runCtx.pluginId,
      runs: count,
      location: runCtx.runtimeLocation,
    }), { contentType: 'application/json', ttlMs: 86_400_000 });
  };

  export const setup = (ctx: ServerPluginContext): void => {
    ctx.registerScheduledJob('acme.snapshot-cron:rollup', runRollup);
  };
  ```
- **Control-plane extension routes (`contributions.controlRoutes`)**: server plugins can expose custom authenticated HTTP APIs under `/api/plugins/<pluginId>/ext` and `/api/plugins/<pluginId>/ext/*` by declaring `contributions.controlRoutes` (`{ auth?: 'admin' | 'authenticated' }`, defaulting to `'admin'` — unauthenticated routes are not supported; requires a `server` entry) and calling `ctx.registerControlRoutes(createRoutes(ctx))` once during `setup(ctx)` (`ServerPluginContext`).
  - Type caller identity at the **standard tier** (zero `internalHostModules` needed) with `new Hono<{ Variables: PluginControlRoutesVars }>()` from `@floway-dev/plugin-sdk`: `c.get('auth')` returns frozen `{ user: { id, username, email, isAdmin }, authMethod, apiKeyId }`.
  - Floway isolates extension sub-apps: `c.env` is `undefined`, raw Floway/credential headers (`x-floway-session`, `x-floway-admin-key`, `authorization`, `proxy-authorization`, `x-api-key`, `x-goog-api-key`, `api-key`, `cookie`, `set-cookie`) and the `?key=` query param are stripped before dispatch, and raw `AuthVars` slots (`user`, `apiKey`, `sessionId`, `authMethod`, `clientSettings`) are not forwarded.
  - Host auth runs BEFORE lazy plugin activation: `'admin'` requires direct admin auth (dashboard session or `x-floway-admin-key`, rejecting non-admins and API-key-authenticated admins with `403`); `'authenticated'` allows any authenticated control-plane user. Base path `/api/plugins/<pluginId>/ext` is stripped so `/` matches both `/ext` and `/ext/`, and `/items` matches `/ext/items`.
  - Error JSON convention: return `c.json({ error: 'message' }, status)` so error payloads match `@floway-dev/web-lib`'s `errorMessageFromPayload`; unhandled `Error` throws produce a 500 `internal_error` JSON envelope.
- **Detail-page UI panel (`contributions.panel`)**: web plugins can render a custom section on their plugin detail page (`/dashboard/admin/plugins/<pluginId>`) by declaring `contributions.panel` (`{ title?: PluginLocalizedText }`; requires a `web` entry) and calling `ctx.registerPanel({ component, load? })` once during `setup(ctx)` (`WebPluginContext`).
  - **Pre-commit initial data loading (`load`)**: ALWAYS load initial panel data inside `load({ pluginId, apiBase, fetch, signal })` rather than a post-mount `useEffect` so the host preloads data before committing route navigation (and before revealing the panel on enable toggle) and renders the panel populated on frame 1 with zero empty-to-populated flashes. Forward `signal` to `fetch(..., { signal })` so cancelled navigations abort cleanly; thrown errors are isolated inside `PluginErrorBoundary` without blocking the host's admin controls.
  - The host passes `PluginPanelProps<TData>`: `{ pluginId, apiBase, fetch, initialData }`, where `apiBase` is `/api/plugins/<encodedPluginId>/ext` and `initialData` is the resolved value returned by `load` (`undefined` when `load` is omitted).
  - `fetch` (both in `load` and on `props.fetch`) is restricted to same-origin requests under `apiBase` (throwing on cross-origin or out-of-scope URLs), attaches `x-floway-session`, preserves `Request` headers, and does **not** log the operator out if a plugin endpoint returns `401`.
  - **Layout contract**: the host renders `<SectionHeader level={4} title={...} />` and mounts the panel component directly inside `<div className={SETTINGS_PAGE_CLASS}>` wrapped only in `PluginErrorBoundary` (zero extra DOM wrappers). Return a fragment (`<>...</>`) of `SettingsCard`, `SettingsExpander`, or `Panel` blocks directly.
  - **Typed RPC & i18n**: use `hc<AppType>(apiBase, { fetch })` from `hono/client` for end-to-end typed requests, and bind `createTypedTranslation<FlattenCatalog<typeof localeEn>>(pluginLocaleNamespace(pluginId))` from `@floway-dev/web-i18n` for compile-time key/interpolation validation (prevents `alwaysFormat: true` runtime throws when numeric placeholders are unformatted).
- **Web UI & i18n**: use `@floway-dev/web-winui` (`fluentComponents`) and `@floway-dev/web-ui`. UnoCSS generates `web/style.css` automatically, `.svg` imports inline automatically, and `src/web/locales/{en,zh-Hans}.ts` must stay structurally aligned. For namespaced upstream kinds (`<pluginId>:<slug>`), bind translations to the dedicated namespace via `createTypedTranslation<FlattenCatalog<typeof localeEn>>(upstreamVendorLocaleNamespace(kind))` and read local keys such as `t('editor.baseUrl')`.
- **Localized manifest text (`PluginLocalizedText`) & short description**: `name`, `description`, `contributions.upstreams[].displayName`, and `contributions.panel.title` in `floway.plugin.ts` accept either a non-empty plain string or an inline BCP-47 locale map (`{ en: '...', 'zh-Hans': '...' }`, requiring a non-empty `en` fallback). Prefer `{ en, 'zh-Hans' }` maps for descriptive UI copy (especially `description`, translated plugin/upstream labels, and panel section titles), while plain strings remain ideal for proper nouns and brand names. Keep `description` very short (half a line to one line) because Floway renders `version | author | description` inline on each plugin card.

## Minimal `controlRoutes` + `panel` Example

```ts
// floway.plugin.ts
import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';

export default defineFlowayPlugin({
  id: 'acme.ops-console',
  name: 'Ops Console',
  version: '0.1.0',
  description: {
    en: 'Operational notes backed by scoped KV',
    'zh-Hans': '基于隔离 KV 的运维备注面板',
  },
  contributions: {
    controlRoutes: { auth: 'admin' },
    panel: { title: { en: 'Ops Console', 'zh-Hans': '运维控制台' } },
  },
  server: { entry: './src/server/index.ts' },
  web: {
    entry: './src/web/index.tsx',
    locales: { en: './src/web/locales/en.ts', 'zh-Hans': './src/web/locales/zh-Hans.ts' },
  },
});
```

```ts
// src/server/index.ts
import { Hono } from 'hono';
import type { PluginControlRoutesVars, ServerPluginContext } from '@floway-dev/plugin-sdk';

export const createRoutes = (ctx: ServerPluginContext) =>
  new Hono<{ Variables: PluginControlRoutesVars }>()
    .get('/status', async c => {
      const { user, authMethod } = c.get('auth');
      const count = (await ctx.kv.get<number>('hits'))?.value ?? 0;
      return c.json({ operator: user.username, authMethod, count });
    })
    .post('/hit', async c => {
      const count = await ctx.kv.increment('hits', 1);
      if (count < 1) return c.json({ error: 'Invalid counter state' }, 400);
      return c.json({ count });
    });

export type OpsConsoleApp = ReturnType<typeof createRoutes>;

export const setup = (ctx: ServerPluginContext): void => {
  ctx.registerControlRoutes(createRoutes(ctx));
};
```

```ts
// src/web/locales/en.ts (keep src/web/locales/zh-Hans.ts structurally identical)
export default {
  actions: { hit: 'Record Hit' },
  status: { title: 'Request Counter', count: 'Hits: {{count, number}}' },
} as const;
```

```tsx
// src/web/index.tsx
import { hc } from 'hono/client';
import { useMemo, useState } from 'react';

import type {
  PluginPanelLoadContext,
  PluginPanelProps,
  WebPluginContext,
} from '@floway-dev/plugin-sdk';
import { createTypedTranslation, pluginLocaleNamespace, type FlattenCatalog } from '@floway-dev/web-i18n';
import { SettingsCard } from '@floway-dev/web-ui';
import { Button } from '@floway-dev/web-winui';
import type { OpsConsoleApp } from '../server/index.ts';
import type localeEn from './locales/en.ts';

interface OpsConsoleStatus {
  readonly count: number;
}

const { useTranslation } = createTypedTranslation<FlattenCatalog<typeof localeEn>>(
  pluginLocaleNamespace('acme.ops-console'),
);

const loadOpsConsole = async ({ apiBase, fetch, signal }: PluginPanelLoadContext): Promise<OpsConsoleStatus> => {
  const client = hc<OpsConsoleApp>(apiBase, { fetch });
  const res = await client.status.$get(undefined, { init: { signal } });
  if (!res.ok) throw new Error(`Failed to load ops console status (HTTP ${res.status})`);
  return await res.json();
};

function OpsConsolePanel({ apiBase, fetch, initialData }: PluginPanelProps<OpsConsoleStatus>) {
  const { t } = useTranslation();
  const client = useMemo(() => hc<OpsConsoleApp>(apiBase, { fetch }), [apiBase, fetch]);
  const [count, setCount] = useState(initialData.count);

  return (
    <>
      <SettingsCard
        action={
          <Button onClick={() => void client.hit.$post().then(async res => {
            if (res.ok) setCount((await res.json()).count);
          })}>
            {t('actions.hit')}
          </Button>
        }
        description={t('status.count', { count })}
        header={t('status.title')}
      />
    </>
  );
}

export const setup = (ctx: WebPluginContext): void => {
  ctx.registerPanel({
    load: loadOpsConsole,
    component: OpsConsolePanel,
  });
};
```

## Minimal Server-Only `modelsCatalog` Example

`floway.plugin.ts` (`web` omitted):

```ts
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

`src/server/index.ts`:

```ts
import type {
  ModelsCatalogEntry,
  ModelsCatalogFormatter,
  ModelsCatalogPluginContext,
  ModelsCatalogTransform,
} from '@floway-dev/plugin-sdk';

const hideProTransform: ModelsCatalogTransform = async (entries, ctx) => {
  if (ctx.signal.aborted || ctx.headers.get('x-acme-tier') !== 'lite') return entries;
  await ctx.kv.increment('lite-requests');
  return entries
    .filter(entry => !entry.model.id.includes('pro'))
    .map((entry): ModelsCatalogEntry => ({
      ...entry,
      model: {
        ...entry.model,
        display_name: `[Lite] ${entry.model.display_name}`,
      },
    }));
};

const acmeFeedFormatter: ModelsCatalogFormatter = {
  match: ctx => ctx.headers.get('x-acme-format') === 'v1',
  format: async (entries, ctx) => {
    const note = await ctx.files.get('banner.txt');
    const generationEntries = entries.filter(entry => entry.model.kind === 'generation');
    return Response.json({
      pluginId: ctx.pluginId,
      tenant: ctx.user.username,
      banner: note ? new TextDecoder().decode(note.data) : null,
      models: generationEntries.map(({ model, contributions }) => ({
        id: model.id,
        label: model.display_name,
        contextWindow: model.limits.max_context_window_tokens ?? null,
        upstreams: contributions.map(c => c.upstream.name),
      })),
    }, { headers: { 'x-acme-curator': 'active' } });
  },
};

export const setup = (ctx: ModelsCatalogPluginContext): void => {
  ctx.registerModelsTransform('acme.catalog-curator:hide-pro', hideProTransform);
  ctx.registerModelsFormatter('acme.catalog-curator:acme-feed', acmeFeedFormatter);
};
```

## CLI

```bash
floway-plugin init <dir> [--id ...] [--name ...] [--version ...] [--kind ...] [--display-name ...] [--url <url>] [--sdk-tarball <spec>] [--force]
floway-plugin update-sdk [--url <url>] [--force] [--skip-typecheck]  # syncs SDK + SKILL.md, prints ABI diff, runs tsc
floway-plugin build [--config ./floway.plugin.ts] [--out ./dist]
floway-plugin check [archive.flwplg]                                 # offline static audit & host ABI check (does not execute setup())
floway-plugin upload [archive.flwplg] [--dry-run] [--url <url>] [--admin-key <key>]  # --dry-run executes server-side setup(ctx) & route compilation preflight; upload installs/updates idempotently
```
