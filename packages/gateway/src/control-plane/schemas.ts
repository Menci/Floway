// Centralized zod schemas for every control-plane route that carries a JSON
// body or non-trivial query string. Two purposes:
//
// 1. Runtime guard — zValidator rejects malformed input before it reaches a
//    handler, with a 400 + `{ error: msg }` response.
//
// 2. Type inference for the Hono RPC client — `hc<AppType>(...)` reads the
//    schemas attached to each route to type `$post({ json })`, `$patch({ json })`,
//    `$get({ query })`, etc. The frontend therefore gets autocomplete on the
//    request shape without a separate codegen step.
//
// Deep upstream-config validation (e.g. Azure URL hostname rules, custom
// pathOverrides and modelsFetch.endpoint URL parsing, per-model endpoint path
// checks) stays with provider validators and handlers, which own the canonical
// error messages. Repository model-aware writes own catalog versions and
// invalidation. The schemas here describe the shape the dashboard sends.

import { z } from 'zod';

import { accessPrincipalSchema, accessRecordInputSchema, accessTargetScopeSchema } from '../access-control/schemas.ts';
import { normalizeDisabledPublicModelIds } from '../repo/disabled-public-models.ts';
import { UPSTREAM_HUE_DEGREES } from '../repo/upstream-parse.ts';
import { CUSTOM_API_KEY_MAX_LENGTH, KEY_SOURCES } from '../shared/api-key-tokens.ts';
import { RETENTION_MAX_SECONDS, SECONDS_PER_DAY } from '../shared/retention.ts';
import { ANTHROPIC_MESSAGES_CACHE_TTL_VALUES, isTelemetryBucketGranularity, isValidCodexAutoApprovalPattern, kindForEndpoints, MODEL_KINDS, MODEL_PREFIX_MAX_LENGTH, MODEL_PREFIX_REGEX, normalizeClientSettingsOverrides, parseNonNegativeDecimalString, QUOTA_DISPLAYS, RERANK_PROTOCOLS, SUPPORTED_LANGUAGES, tokenUsageUnattributedUserId, type TelemetryBucketGranularity } from '@floway-dev/protocols/common';
import { ALL_UPSTREAM_KINDS, type FlagOverrides, parseFlagOverridesWire } from '@floway-dev/upstream';

// --- shared atoms ---

// Reuse the runtime parseFlagOverridesWire so unknown-id and type errors
// carry the canonical messages. The transform keeps the schema-validated
// output typed as FlagOverrides for the RPC client. An exact-optional key runs
// its schema even when absent and keeps the key unless that schema rejects
// `undefined`, so the guard ahead of the transform does that rejecting.
// https://github.com/colinhacks/zod/issues/6236
const flagOverridesSchema = z.unknown().refine(value => value !== undefined).transform((value, ctx): FlagOverrides => {
  try {
    return parseFlagOverridesWire(value);
  } catch (e) {
    ctx.issues.push({ code: 'custom', message: e instanceof Error ? e.message : String(e), input: value });
    return z.NEVER;
  }
});

// Like flag_overrides, the disabled-models field normalizes at the API edge so a
// create/update response echoes exactly what gets persisted (trimmed, de-duped).
// There is no id allowlist to enforce — any string is a legal public model id —
// so this only trims and de-dupes rather than rejecting unknown ids.
const disabledPublicModelIdsSchema = z.array(z.string()).transform(normalizeDisabledPublicModelIds);

// The structured endpoint capability map, shared by per-model config and the
// custom upstream-level fallback. A present key declares the endpoint is served.
// One concept, all endpoints — the runtime validators enforce presence/emptiness
// rules.
const modelEndpointsSchema = z.object({
  openaiCompletions: z.object({}).exactOptional(),
  openaiChatCompletions: z.object({}).exactOptional(),
  openaiResponses: z.object({}).exactOptional(),
  anthropicMessages: z.object({}).exactOptional(),
  geminiGenerateContent: z.object({}).exactOptional(),
  openaiEmbeddings: z.object({}).exactOptional(),
  openaiImagesGenerations: z.object({}).exactOptional(),
  openaiImagesEdits: z.object({}).exactOptional(),
  openaiAudioTranscriptions: z.object({}).exactOptional(),
  rerank: z.object({}).exactOptional(),
  decision: z.object({}).exactOptional(),
});

const priceSchema = z.string().transform((value, ctx) => {
  try {
    return parseNonNegativeDecimalString(value, 'price');
  } catch (cause) {
    ctx.issues.push({ code: 'custom', message: cause instanceof Error ? cause.message : String(cause), input: value });
    return z.NEVER;
  }
});
const pricingMetricShape = {
  input_tokens: priceSchema.exactOptional(),
  output_tokens: priceSchema.exactOptional(),
  input_cache_read_tokens: priceSchema.exactOptional(),
  input_cache_write_tokens: priceSchema.exactOptional(),
  input_cache_write_1h_tokens: priceSchema.exactOptional(),
  input_image_tokens: priceSchema.exactOptional(),
  output_image_tokens: priceSchema.exactOptional(),
  input_audio_tokens: priceSchema.exactOptional(),
  input_audio_seconds: priceSchema.exactOptional(),
  rerank_searches: priceSchema.exactOptional(),
};

const modalityArraySchema = z.array(z.enum(['text', 'image']))
  .min(1)
  .transform(arr => Array.from(new Set(arr)));

const inputModalityArraySchema = z.array(z.enum(['text', 'image', 'audio']))
  .min(1).transform(arr => Array.from(new Set(arr)));

const modalitiesSchema = z.object({
  input: inputModalityArraySchema,
  output: modalityArraySchema,
});

const effortSchema = z.object({
  supported: z.array(z.string().min(1))
    .min(1)
    .transform(arr => Array.from(new Set(arr))),
  default: z.string().min(1),
}).refine(
  r => r.supported.includes(r.default),
  { message: 'effort.default must appear in effort.supported' },
);

const budgetTokensSchema = z.object({
  min: z.number().int().nonnegative().exactOptional(),
  max: z.number().int().nonnegative().exactOptional(),
}).refine(
  r => r.min === undefined || r.max === undefined || r.max >= r.min,
  { message: 'budget_tokens.max must be >= budget_tokens.min' },
);

const reasoningSchema = z.object({
  effort: effortSchema.exactOptional(),
  budget_tokens: budgetTokensSchema.exactOptional(),
  adaptive: z.literal(true).exactOptional(),
  mandatory: z.literal(true).exactOptional(),
}).refine(
  r => r.effort !== undefined || r.budget_tokens !== undefined || r.adaptive !== undefined || r.mandatory !== undefined,
  { message: 'reasoning must have at least one of effort, budget_tokens, adaptive, mandatory' },
);

const chatSchema = z.object({
  modalities: modalitiesSchema.exactOptional(),
  // A real boolean, unlike reasoning.adaptive / reasoning.mandatory: false is
  // the upstream stating it rejects detail 'original', not the absence of a
  // statement.
  image_detail_original: z.boolean().exactOptional(),
  reasoning: reasoningSchema.exactOptional(),
});

// Shared limits shape used by both the upstream-model schema and the
// alias's announced-metadata override.
const limitsSchema = z.object({
  max_context_window_tokens: z.number().exactOptional(),
  max_prompt_tokens: z.number().exactOptional(),
  max_output_tokens: z.number().exactOptional(),
});

const opaqueBlobCompatibilityScopeSchema = z.object({
  bindToUpstream: z.boolean(),
  key: z.string().min(1).exactOptional(),
}).strict();

// Mirrors the runtime UpstreamModelConfig in @floway-dev/upstream.
// Azure, Vertex, custom, and ollama upstreams share this per-model entry; the
// canonical per-model endpoint validation lives in the runtime validator.
const upstreamModelSchema = z.object({
  upstreamModelId: z.string().min(1),
  publicModelId: z.string().exactOptional(),
  kind: z.enum(MODEL_KINDS).exactOptional(),
  endpoints: modelEndpointsSchema,
  rerankTarget: z.object({
    protocol: z.enum(RERANK_PROTOCOLS),
    path: z.string().exactOptional(),
  }).strict().exactOptional(),
  display_name: z.string().exactOptional(),
  pricing: z.object({
    entries: z.array(z.object({
      selector: z.record(z.string(), z.unknown()).exactOptional(),
      rates: z.object(pricingMetricShape).strict(),
    }).strict()).min(1),
  }).strict().exactOptional(),
  flagOverrides: flagOverridesSchema.exactOptional(),
  limits: limitsSchema.exactOptional(),
  chat: chatSchema.exactOptional(),
  opaqueBlobCompatibilityScope: opaqueBlobCompatibilityScopeSchema.exactOptional(),
}).refine(
  m => m.chat === undefined || m.kind === undefined || m.kind === 'chat',
  { message: "chat metadata only allowed when kind === 'chat'", path: ['chat'] },
).refine(
  m => kindForEndpoints(m.endpoints) !== 'rerank' || m.rerankTarget !== undefined,
  { message: 'rerankTarget is required when endpoints select rerank', path: ['rerankTarget'] },
).refine(
  m => m.rerankTarget === undefined || kindForEndpoints(m.endpoints) === 'rerank',
  { message: 'rerankTarget is only allowed when endpoints select rerank', path: ['rerankTarget'] },
);

const customConfigSchema = z.object({
  baseUrl: z.string().min(1),
  // Structured capability map — the runtime parser permits an empty map for
  // an upstream serving only kind-derived models.
  endpoints: modelEndpointsSchema,
  // Empty means anonymous upstream access.
  apiKey: z.string(),
  // PATCH passes `null` to explicitly clear pathOverrides; nullable() keeps
  // that escape hatch.
  pathOverrides: z.record(z.string(), z.string()).nullable().exactOptional(),
  ingressHeadersRules: z.array(z.object({
    key: z.string(),
    value: z.string().nullable(),
  }).strict()),
  // Live upstream /models fetch. The catalog endpoint has no request protocol
  // to infer authentication from, so it carries its own scheme. `endpoint`
  // parsing happens in the runtime.
  modelsFetch: z.object({
    enabled: z.boolean(),
    authStyle: z.enum(['bearer', 'x-api-key', 'x-goog-api-key']),
    endpoint: z.string().exactOptional(),
  }).exactOptional(),
});

const azureConfigSchema = z.object({
  endpoint: z.string().min(1),
  apiKey: z.string().exactOptional(),
});

// `credentials` is the JSON text of application_default_credentials.json,
// parsed by `@floway-dev/upstream-vertex`. A blank `projectId` falls back to
// the project named in the credentials.
const vertexConfigSchema = z.object({
  projectId: z.string().exactOptional(),
  location: z.string().min(1),
  credentials: z.string().exactOptional(),
});

const kimiCodeConfigSchema = z.object({
  region: z.enum(['china', 'overseas']),
  apiKey: z.string().min(1),
});

const ollamaConfigSchema = z.object({
  baseUrl: z.string().min(1),
  // Optional: required against ollama.com, typically absent for a private
  // daemon. PATCH passes `null` to explicitly clear it.
  apiKey: z.string().nullable().exactOptional(),
  // Whether this upstream is an Ollama Cloud account whose usage windows the
  // gateway reads; see the provider config for why a base URL cannot answer it.
  cloudUsage: z.boolean().exactOptional(),
});

const customManualModelsSchema = z.array(upstreamModelSchema);

const azureManualModelsSchema = z.array(upstreamModelSchema)
  .min(1, 'manual_models must be a non-empty array')
  .refine(models => models.every(model => model.kind !== 'rerank'), {
    message: 'rerank models require a custom upstream',
  });

const vertexManualModelsSchema = z.array(upstreamModelSchema)
  .min(1, 'manual_models must be a non-empty array');

const ollamaManualModelsSchema = z.array(upstreamModelSchema)
  .refine(models => models.every(model => model.kind !== 'rerank'), {
    message: 'rerank models require a custom upstream',
  });

// --- auth ---

// Cap PBKDF2 input length: 1024 bytes — well above any real passphrase. The
// CPU cost dependency on length is sub-linear past SHA-256's 64-byte block
// (oversize keys are pre-hashed once before the iteration loop), but the
// JSON-parse + zod + pre-hash work is still worth bounding.
const passwordSchema = z.string().min(1).max(1024);

// Both fields are allowed empty so the blank-username login path (ADMIN_KEY
// match, or the dev-only passwordless shortcut when ADMIN_KEY is unset)
// passes validation; the login handler dispatches on the empty values.
export const authLoginBody = z.object({
  username: z.string().regex(/^[a-zA-Z0-9_.\-]{0,64}$/, 'username must be 0-64 chars of [A-Za-z0-9_.-] (empty for ADMIN_KEY login)'),
  password: z.string().max(1024),
});

// --- users ---

export const USERNAME_PATTERN = /^[a-zA-Z0-9_.\-]{1,64}$/;

const usernameSchema = z.string().regex(USERNAME_PATTERN, 'username must be 1-64 chars of [A-Za-z0-9_.-]');

export const createUserBody = z.object({
  username: usernameSchema,
  password: passwordSchema,
  isAdmin: z.boolean().exactOptional(),
  groupIds: z.array(z.number().int().positive()).exactOptional(),
});

export const updateUserBody = z.object({
  username: usernameSchema.exactOptional(),
  password: passwordSchema.exactOptional(),
  isAdmin: z.boolean().exactOptional(),
  groupIds: z.array(z.number().int().positive()).exactOptional(),
});

const groupMemberIdsSchema = z.array(z.number().int().positive())
  .refine(ids => new Set(ids).size === ids.length, { message: 'memberIds contains duplicates' });

export const createGroupBody = z.object({
  name: z.string().trim().min(1).max(64),
  hue: z.number().int().min(0).max(359),
  memberIds: groupMemberIdsSchema.exactOptional(),
});

export const updateGroupBody = z.object({
  name: z.string().trim().min(1).max(64).exactOptional(),
  hue: z.number().int().min(0).max(359).exactOptional(),
  memberIds: groupMemberIdsSchema.exactOptional(),
}).refine(body => body.name !== undefined || body.hue !== undefined || body.memberIds !== undefined, { message: 'Provide a name, hue, or memberIds to update.' });

export const accessRecordBody = accessRecordInputSchema;

export const resolveAccessBody = z.object({
  principal: accessPrincipalSchema,
  scope: accessTargetScopeSchema,
  excludeRecordId: z.number().int().positive().exactOptional(),
}).strict();

export const reorderAccessRecordsBody = z.object({
  expectedIds: z.array(z.number().int().positive()).min(2),
  ids: z.array(z.number().int().positive()).min(2),
}).strict().refine(({ expectedIds, ids }) => new Set(expectedIds).size === expectedIds.length
  && new Set(ids).size === ids.length && expectedIds.length === ids.length && ids.every(id => expectedIds.includes(id)),
{ message: 'Reordering must preserve exactly the same rule IDs.' });

export const changeOwnPasswordBody = z.object({
  currentPassword: passwordSchema,
  newPassword: passwordSchema,
});

export const updateOwnPreferencesBody = z.object({
  quotaDisplay: z.enum(QUOTA_DISPLAYS).exactOptional(),
  language: z.enum(SUPPORTED_LANGUAGES).nullable().exactOptional(),
  uiTextEditor: z.boolean().exactOptional(),
  mergeModelVariants: z.boolean().exactOptional(),
  foldSmallSeries: z.boolean().exactOptional(),
}).refine(body => Object.values(body).some(value => value !== undefined), {
  error: 'Provide at least one preference',
});

// --- api keys ---

// `dump_retention_seconds`: null disables capture; a positive integer is the
// per-record TTL in seconds. Zero would mean "capture but expire immediately"
// which has no sensible behavior, so it is rejected at the schema layer.
// The 10-year upper bound rejects absurd inputs as a clean validation error
// rather than letting them through as de-facto "never expire".
const dumpRetentionSecondsSchema = z.number().int().positive().max(RETENTION_MAX_SECONDS).nullable();
// Keep the wire/storage unit aligned with dump retention while requiring the
// dashboard's whole-day OpenAI Responses contract at every control-plane boundary.
const openaiResponsesRetentionSecondsSchema = z.union([
  z.literal(0),
  z.number().int().min(SECONDS_PER_DAY).max(RETENTION_MAX_SECONDS).multipleOf(SECONDS_PER_DAY),
]);

// `key_source` picks how the raw key on this create/rotate request is
// produced: 'generate' means the gateway mints an sk-...T3BlbkFJ... token
// for this write; 'custom' means the request carries the token verbatim in
// `custom_key`. The choice is per-call — the shape is not persisted, and a
// later rotate is free to switch styles without any state on the row.
const keySourceShape = {
  key_source: z.enum(KEY_SOURCES).exactOptional(),
  custom_key: z.string().max(CUSTOM_API_KEY_MAX_LENGTH).exactOptional(),
};

const apiKeyUpstreamIdsSchema = z.array(z.string().min(1))
  .refine(ids => new Set(ids).size === ids.length, { message: 'upstream_ids contains duplicates' }).nullable().exactOptional();

const streamingHttpProtocolBooleansSchema = z.object({
  openaiResponses: z.boolean().exactOptional(),
  openaiChatCompletions: z.boolean().exactOptional(),
  anthropicMessages: z.boolean().exactOptional(),
  geminiGenerateContent: z.boolean().exactOptional(),
  openaiCompletions: z.boolean().exactOptional(),
  openaiAudioTranscriptions: z.boolean().exactOptional(),
}).strict();

const earlyStreamResponseOverrideSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('all'),
    value: z.boolean(),
  }).strict(),
  z.object({
    mode: z.literal('per-protocol'),
    protocols: streamingHttpProtocolBooleansSchema,
  }).strict(),
]);

const codexAutoApprovalModelsSchema = z.array(
  z.string().refine(isValidCodexAutoApprovalPattern, 'Enter a non-empty regular expression.'),
);

export const clientSettingsOverridesBody = z.object({
  randomizeUpstreams: z.boolean().exactOptional(),
  openaiResponsesRetentionSeconds: openaiResponsesRetentionSecondsSchema.exactOptional(),
  earlyStreamResponse: earlyStreamResponseOverrideSchema.exactOptional(),
  openaiResponsesPingKeepAlive: z.boolean().exactOptional(),
  anthropicMessagesCacheTtl: z.enum(ANTHROPIC_MESSAGES_CACHE_TTL_VALUES).exactOptional(),
  codexAutoApprovalModels: codexAutoApprovalModelsSchema.exactOptional(),
}).strict().transform(normalizeClientSettingsOverrides);

export const createKeyBody = z.object({
  name: z.string().min(1),
  enabled: z.boolean().exactOptional(),
  upstream_ids: apiKeyUpstreamIdsSchema,
  dump_retention_seconds: dumpRetentionSecondsSchema.exactOptional(),
  client_settings: clientSettingsOverridesBody.exactOptional(),
  ...keySourceShape,
});

export const rotateKeyBody = z.object(keySourceShape);

export const updateKeyBody = z.object({
  name: z.string().min(1).exactOptional(),
  enabled: z.boolean().exactOptional(),
  upstream_ids: apiKeyUpstreamIdsSchema,
  dump_retention_seconds: dumpRetentionSecondsSchema.exactOptional(),
  client_settings: clientSettingsOverridesBody.exactOptional(),
});

// --- upstreams ---

// Per-upstream proxy fallback list. Each entry is an object with a required
// `id` (a proxy id known to the proxies repo, or a built-in direct transport)
// and an optional `colos` whitelist
// of location tags (Cloudflare colos / the Node `RUNTIME_LOCATION` env
// var). `colos` is intentionally not cross-checked against a known-colo list
// — Node `RUNTIME_LOCATION` is free-form and CF adds new colos we haven't
// enumerated. When present it must be non-empty: stored and wire shapes stay
// symmetric, so "all colos" is always the absent field.
const proxyFallbackListSchema = z.array(z.object({
  id: z.string().min(1),
  colos: z.array(z.string().min(1)).min(1).exactOptional(),
}));

// Per-upstream model name prefix policy. `null` clears the policy (the upstream
// publishes and accepts bare ids only). The handler then funnels the shape
// through `normalizeModelPrefix` so the persisted form matches what the
// runtime expects — order canonicalised, and `listed` entries outside
// `addressable` are rejected as a contract violation.
const addressableFormSchema = z.enum(['unprefixed', 'prefixed']);

const modelPrefixSchema = z.object({
  prefix: z.string().max(MODEL_PREFIX_MAX_LENGTH).regex(MODEL_PREFIX_REGEX, 'must end with / and use letters, digits, dot, dash, underscore, or slash'),
  addressable: z.array(addressableFormSchema).nonempty(),
  listed: z.array(addressableFormSchema),
}).nullable();

// The badge hue, an OKLCH hue angle. Half-open at the top because 360° and 0°
// are the same angle and storing both would let two rows carry one hue under
// two names.
const upstreamHueSchema = z.number().int().min(0).max(UPSTREAM_HUE_DEGREES - 1);

const upstreamBaseFields = {
  name: z.string().min(1),
  enabled: z.boolean().exactOptional(),
  usage_refresh_interval_minutes: z.number().int().nonnegative().exactOptional(),
  sort_order: z.never({ error: 'New upstreams always append after the current order.' }).exactOptional(),
  flag_overrides: flagOverridesSchema.exactOptional(),
  disabled_public_model_ids: disabledPublicModelIdsSchema.exactOptional(),
  proxy_fallback_list: proxyFallbackListSchema.exactOptional(),
  model_prefix: modelPrefixSchema.exactOptional(),
  hue: upstreamHueSchema,
};

// Create accepts a discriminated union on `kind` for per-provider config
// validation. New upstreams always append after the current order.
export const createUpstreamBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('custom'), ...upstreamBaseFields, config: customConfigSchema, manual_models: customManualModelsSchema.exactOptional() }),
  z.object({ kind: z.literal('azure'), ...upstreamBaseFields, config: azureConfigSchema, manual_models: azureManualModelsSchema }),
  z.object({ kind: z.literal('vertex'), ...upstreamBaseFields, config: vertexConfigSchema, manual_models: vertexManualModelsSchema }),
  // Copilot / ChatGPT / Claude Code carry OAuth-derived credentials that the
  // create page populates via the corresponding OAuth-exchange helper
  // before Save. `state` is accepted here as an opaque payload; the
  // per-kind assertXxxUpstreamRecord in the handler narrows it once the
  // request lands.
  z.object({ kind: z.literal('copilot'), ...upstreamBaseFields, config: z.unknown(), state: z.unknown().exactOptional() }),
  z.object({ kind: z.literal('chatgpt'), ...upstreamBaseFields, config: z.unknown(), state: z.unknown().exactOptional() }),
  z.object({ kind: z.literal('claude-code'), ...upstreamBaseFields, config: z.unknown(), state: z.unknown().exactOptional() }),
  z.object({ kind: z.literal('kimi-code'), ...upstreamBaseFields, config: kimiCodeConfigSchema }),
  z.object({ kind: z.literal('ollama'), ...upstreamBaseFields, config: ollamaConfigSchema, manual_models: ollamaManualModelsSchema.exactOptional() }),
]);

// Update is kind-agnostic: kind is read from the existing record, and
// the config shape is validated by the handler against that record's kind.
// Patches omit fields they don't change; `config` may be a partial patch object
// that the handler shallow-merges with the existing config.
//
// `kind` may appear in the body so the handler can return the canonical
// "kind cannot be changed" 400 when a caller tries to switch kinds;
// without this field the schema would silently strip it and the API would
// look like it had accepted the change.
export const updateUpstreamBody = z.object({
  kind: z.enum(ALL_UPSTREAM_KINDS).exactOptional(),
  name: z.string().min(1).exactOptional(),
  enabled: z.boolean().exactOptional(),
  usage_refresh_interval_minutes: z.number().int().nonnegative().exactOptional(),
  sort_order: z.never({ error: 'Use the upstream reorder endpoint to change sort_order.' }).exactOptional(),
  flag_overrides: flagOverridesSchema.exactOptional(),
  disabled_public_model_ids: disabledPublicModelIdsSchema.exactOptional(),
  proxy_fallback_list: proxyFallbackListSchema.exactOptional(),
  model_prefix: modelPrefixSchema.exactOptional(),
  hue: upstreamHueSchema.exactOptional(),
  // Patches only carry field diffs, not per-kind shape validation — the
  // handler dispatches on the existing row's kind and enforces the shape
  // there (Copilot/ChatGPT/Claude Code reject a config patch outright, since
  // OAuth-managed slices belong to the action endpoints; the rest run
  // through `assertXxxUpstreamRecord`). `z.record(z.unknown())` blocks
  // primitives / arrays / null from reaching the handler as `config`.
  config: z.record(z.string(), z.unknown()).exactOptional(),
  manual_models: z.array(upstreamModelSchema).exactOptional(),
});

export const reorderUpstreamsBody = z.object({
  expectedIds: z.array(z.string().min(1)).min(2),
  ids: z.array(z.string().min(1)).min(2),
}).strict().refine(({ expectedIds, ids }) => new Set(expectedIds).size === expectedIds.length
  && new Set(ids).size === ids.length && expectedIds.length === ids.length && ids.every(id => expectedIds.includes(id))
  && ids.some((id, index) => id !== expectedIds[index]),
{ message: 'Reordering must change the order while preserving exactly the same upstream IDs.' });

// Shared envelope for the record-body action contract used by every
// action endpoint (OAuth exchange/refresh, quota, probe, draft preview,
// etc.). The client posts its full draft record; the server reads only
// fields relevant to the specific action (credentials in config/state,
// proxy_fallback_list for routing) and produces a targeted patch. Kind
// and id validation is deferred to the handler so a single schema
// serves every provider.
export const upstreamRecordEnvelope = z.object({
  id: z.string(),
  kind: z.string(),
  config: z.unknown(),
  state: z.unknown(),
  proxy_fallback_list: proxyFallbackListSchema.exactOptional(),
}).passthrough();

const recordOnlyBody = z.object({ record: upstreamRecordEnvelope });

// Shared authorize-url contract for the ChatGPT and claude-code authorize-url
// endpoints: the draft record plus the SPA-held PKCE challenge/state pair.
const oauthAuthorizeUrlBody = z.object({ record: upstreamRecordEnvelope, challenge: z.string().min(1), state: z.string().min(1) });

export const copilotOAuthDeviceLoginStartBody = recordOnlyBody;

export const copilotOAuthDeviceLoginPollBody = z.object({
  record: upstreamRecordEnvelope,
  deviceCode: z.string().min(1),
});

export const copilotQuotaBody = recordOnlyBody;

// --- ChatGPT OAuth (record-body contract) ---
//
// PKCE state is fully SPA-held: the dashboard mints `{verifier, challenge,
// state}` in the browser via Web Crypto, stores `{verifier, state}` in
// sessionStorage, and posts `challenge + state` here so the server can stamp
// them into the upstream's authorize URL. The server never sees the
// verifier until the callback comes back as `{code, verifier}` on exchange.

export const chatgptOAuthAuthorizeUrlBody = oauthAuthorizeUrlBody;

// Preview takes no record: it reads a pasted document and reports what is in
// it, without touching any upstream.
export const chatgptImportPreviewBody = z.object({
  raw_json: z.string().min(1),
});

export const chatgptImportExchangeBody = z.object({
  record: upstreamRecordEnvelope,
  json: z.object({
    raw_json: z.string().min(1),
    source_index: z.number().int().nonnegative(),
  }).exactOptional(),
  callback: z.object({
    code: z.string().min(1),
    verifier: z.string().min(1),
  }).exactOptional(),
  // Only the bearer is required. Every other field is the operator stating
  // something the tokens cannot say, so `null` and an omitted key mean the
  // same thing and the provider decides what a value is worth.
  manual: z.object({
    access_token: z.string().min(1),
    refresh_token: z.string().nullable().exactOptional(),
    id_token: z.string().nullable().exactOptional(),
    account_id: z.string().nullable().exactOptional(),
    email: z.string().nullable().exactOptional(),
    plan_type: z.string().nullable().exactOptional(),
    expires_at: z.union([z.number(), z.string()]).nullable().exactOptional(),
  }).exactOptional(),
}).refine(
  b => [b.json, b.callback, b.manual].filter(value => value !== undefined).length === 1,
  { message: 'Provide exactly one of json, callback, or manual' },
);

export const chatgptOAuthRefreshBody = recordOnlyBody;

export const chatgptRateLimitResetCreditsBody = recordOnlyBody;

export const chatgptRateLimitResetConsumeBody = z.object({
  record: upstreamRecordEnvelope,
  credit_id: z.string().min(1),
  idempotency_key: z.string().min(1),
});

// --- claude-code OAuth + setup-token + probe (record-body contract) ---

// Shared by claude-code OAuth + Setup-Token callbacks.
const oauthCallbackSchema = z.object({
  code: z.string().min(1),
  verifier: z.string().min(1),
  state: z.string().min(1),
});

export const claudeCodeOAuthAuthorizeUrlBody = oauthAuthorizeUrlBody;

export const claudeCodeOAuthExchangeBody = z.object({
  record: upstreamRecordEnvelope,
  credentials_json: z.string().min(1).exactOptional(),
  callback: oauthCallbackSchema.exactOptional(),
}).refine(
  b => (b.credentials_json !== undefined) !== (b.callback !== undefined),
  { message: 'Provide exactly one of credentials_json or callback' },
);

export const claudeCodeOAuthRefreshBody = recordOnlyBody;

export const claudeCodeSetupTokenAuthorizeUrlBody = oauthAuthorizeUrlBody;

export const claudeCodeSetupTokenExchangeBody = z.object({
  record: upstreamRecordEnvelope,
  callback: oauthCallbackSchema,
});

export const claudeCodeProbeBody = recordOnlyBody;

// --- kimi-code ---

export const kimiCodeUsageBody = recordOnlyBody;

// --- ollama ---

export const ollamaUsageBody = recordOnlyBody;

// --- agent setup ---
//
// The lease update/heartbeat wire schemas live in @floway-dev/agent-setup
// alongside the route factory that consumes them; the gateway mounts those
// routes rather than re-declaring their bodies here.

// --- proxies ---
//
// Proxy URLs accept the URI schemes parsed by `parseProxyUri` in
// @floway-dev/proxy: http, https, socks5, ss, trojan, vless. `ss://`
// carries both the legacy AEAD-2018 and 2022-blake3 ciphersuites
// (disambiguated by userinfo shape), and `vless://?security=reality` routes
// to REALITY. We don't pre-validate the URI shape in zod — the handler runs
// `parseProxyUri` and returns its error message verbatim so the operator
// sees the canonical "unsupported scheme" / "missing password" feedback.

// Per-proxy dial-stage timeout. Capped at 600s (10min): an operator
// override beyond that would let a single dead proxy stall the fallback
// chain past any reasonable client deadline.
const dialTimeoutSecondsSchema = z.number().int().min(1).max(600);

export const createProxyBody = z.object({
  name: z.string().min(1).max(200),
  url: z.string().min(1),
  dial_timeout_seconds: dialTimeoutSecondsSchema.nullable().exactOptional(),
});

export const updateProxyBody = z.object({
  name: z.string().min(1).max(200).exactOptional(),
  url: z.string().min(1).exactOptional(),
  // nullable so the operator can clear back to the gateway-wide default;
  // absent vs. null is meaningful in PATCH.
  dial_timeout_seconds: dialTimeoutSecondsSchema.nullable().exactOptional(),
});

// `url` carries the live URL the operator currently has in the editor so the
// test runs against the in-progress form before any persistence; the endpoint
// validates the URL parses but does not load a stored row. `anchor` names a
// known IP-echo HTTPS service — three distinct anchors (ipify, AWS checkip,
// ident.me v6-only) so an operator debugging "wrong egress IP" or "v4 vs v6
// routing" can rerun the test against a different anchor without needing to
// teach the gateway a new endpoint.
export const testProxyBody = z.object({
  url: z.string().min(1),
  dial_timeout_seconds: dialTimeoutSecondsSchema.nullable().exactOptional(),
  anchor: z.enum(['ipify', 'aws', 'ident.me-v6']).exactOptional(),
});

// `upstream_id` narrows the reset to a single (proxy, upstream) pair; without
// it the handler clears every backoff row for the proxy. `min(1)` rejects
// `""` at the boundary — the handler treats undefined as "clear all" and
// would otherwise read the empty string as a real id, deleting nothing and
// reporting success on malformed input.
export const resetBackoffBody = z.object({
  upstream_id: z.string().min(1).exactOptional(),
});

export const proxyOptionsQuery = z.object({ upstream_id: z.string().min(1) });
export const upstreamOptionsQuery = z.object({ view: z.enum(['key', 'audit', 'all']).exactOptional() });

// --- search config ---

export const webSearchConfigSchema = z.object({
  backend: z.enum(['disabled', 'tavily', 'microsoft-web-iq', 'jina']),
  tavily: z.object({ apiKey: z.string() }),
  microsoftWebIq: z.object({ apiKey: z.string() }),
  jina: z.object({ apiKey: z.string() }),
  passthroughOpenAiSearch: z.object({
    enabled: z.boolean(),
    upstreamId: z.string(),
    model: z.string(),
  }),
}).superRefine((config, ctx) => {
  if (!config.passthroughOpenAiSearch.enabled) return;
  if (config.passthroughOpenAiSearch.upstreamId.trim() === '') {
    ctx.addIssue({ code: 'custom', path: ['passthroughOpenAiSearch', 'upstreamId'], message: 'Select an upstream' });
  }
  if (config.passthroughOpenAiSearch.model.trim() === '') {
    ctx.addIssue({ code: 'custom', path: ['passthroughOpenAiSearch', 'model'], message: 'Select a model' });
  }
});

// --- model aliases ---

// Per-target chat rules. Field names mirror the IR slot each value overlays.
// Values forward verbatim — no capability narrowing here, so an operator
// can drive a feature the catalog hasn't advertised yet. All open-string
// fields (`effort` + `summary` on the reasoning sub-block below,
// `verbosity` + `serviceTier` on the outer rules schema) accept any
// string for the same reason; the dashboard pins canonical presets as
// combobox suggestions.
const chatAliasReasoningSchema = z.object({
  effort: z.string().min(1).exactOptional(),
  budget_tokens: z.number().int().nonnegative().exactOptional(),
  adaptive: z.boolean().exactOptional(),
  summary: z.string().min(1).exactOptional(),
}).strict().refine(
  // `adaptive` and a pinned `budget_tokens` are mutually exclusive on the
  // Anthropic Messages wire — `thinking.type` is one of `adaptive` or `enabled`, and
  // only the `enabled` branch carries a `budget_tokens`. Storing both on the
  // same rule would silently discard the budget at overlay time.
  r => !(r.adaptive === true && r.budget_tokens !== undefined),
  {
    message: 'reasoning.adaptive=true cannot be combined with reasoning.budget_tokens — adaptive mode auto-determines the budget',
    path: ['budget_tokens'],
  },
);

const chatAliasRulesSchema = z.object({
  reasoning: chatAliasReasoningSchema.exactOptional(),
  verbosity: z.string().min(1).exactOptional(),
  serviceTier: z.string().min(1).exactOptional(),
}).strict();

// Rules are validated against the alias-level kind in the superRefine pass
// below — chat-kind aliases accept ChatAliasRules; other kinds require an
// empty object. Each target_model_id is opaque (no `/` semantics in the
// alias layer), so the only structural check is non-emptiness.
const aliasTargetSchema = z.object({
  target_model_id: z.string().min(1),
  rules: z.record(z.string(), z.unknown()),
});

// Operator override for an alias's announced /v1/models payload. Both
// sub-fields are independently optional, and the listing pipeline falls
// back to the rule-aware automatic computation for any TOP-LEVEL
// sub-block (`limits` / `chat`) the operator did not provide — a present
// sub-block replaces the computed counterpart wholesale, not per-leaf.
// `chatSchema` and `limitsSchema` are the same shapes the upstream-model
// surface validates, so the override carries the catalog's full
// vocabulary.
const announcedMetadataSchema = z.object({
  limits: limitsSchema.exactOptional(),
  chat: chatSchema.exactOptional(),
});

const aliasBaseShape = {
  name: z.string().min(1),
  kind: z.enum(MODEL_KINDS),
  selection: z.enum(['random', 'first-available']),
  display_name: z.string().min(1).nullable(),
  visible_in_models_list: z.boolean(),
  targets: z.array(aliasTargetSchema).min(1),
  announced_metadata: announcedMetadataSchema.nullable(),
  sort_order: z.number().int().exactOptional(),
};

const aliasBodyCore = z.object(aliasBaseShape);

// superRefine cross-validates each target's `rules` against the alias-level
// kind. Chat: parse through `chatAliasRulesSchema` and surface the inner
// issue verbatim. Non-chat kinds require `{}` until a future
// schema lands. `announced_metadata.chat` is bound to the same invariant:
// a chat block on a non-chat alias would land on the InternalModel row and
// leak an incoherent `chat: {...}` sidecar onto `/v1/models` for a row
// whose `kind` says it does not carry one.
const aliasBodyRulesRefinement = (
  value: z.infer<typeof aliasBodyCore>,
  ctx: z.core.$RefinementCtx,
): void => {
  value.targets.forEach((target, index) => {
    if (value.kind === 'chat') {
      const parsed = chatAliasRulesSchema.safeParse(target.rules);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.issues.push({
            code: 'custom',
            message: issue.message,
            path: ['targets', index, 'rules', ...issue.path],
            input: target.rules,
          });
        }
      }
      return;
    }
    if (Object.keys(target.rules).length !== 0) {
      ctx.issues.push({
        code: 'custom',
        message: `rules must be empty for kind=${value.kind}`,
        path: ['targets', index, 'rules'],
        input: target.rules,
      });
    }
  });
  if (value.kind !== 'chat' && value.announced_metadata?.chat !== undefined) {
    ctx.issues.push({
      code: 'custom',
      message: `announced_metadata.chat is only allowed for kind='chat' aliases`,
      path: ['announced_metadata', 'chat'],
      input: value.announced_metadata.chat,
    });
  }
};

// Create and update share the same body shape — the difference is operational:
// create rejects PK collisions, update reads the path `:name` as the old name
// and treats a different `body.name` as a rename. Splitting them keeps the
// type names self-documenting at the RPC-client surface.
export const createAliasBody = aliasBodyCore.superRefine(aliasBodyRulesRefinement);
export const updateAliasBody = aliasBodyCore.superRefine(aliasBodyRulesRefinement);

// --- site settings ---

export const SITE_NAME_MAX_LENGTH = 64;

// An absent or blank name is the operator clearing the override; the built-in
// default lives in the dashboard, not in the database.
export const siteSettingsBody = z.object({
  site_name: z.string()
    .max(SITE_NAME_MAX_LENGTH, { error: `site_name must be at most ${SITE_NAME_MAX_LENGTH} characters` })
    .nullish()
    .transform(value => value == null || value.trim() === '' ? null : value.trim()),
});

// --- data transfer ---

export const importBody = z.object({
  version: z.literal(29, { error: 'version must be 29 — older export formats are not supported; re-export from the current deployment' }),
  mode: z.enum(['merge', 'replace'], { error: "mode must be 'merge' or 'replace'" }),
  data: z.unknown().exactOptional(),
});

export const exportQuery = z.object({
  include_performance: z.string().exactOptional(),
});

// --- query strings (token-usage, search-usage, performance) ---
//
// `view` is required on the record-oriented token and search Usage endpoints.
// Their two views return different payload shapes, so deriving one from the
// caller's capability would make the same URL silently widen after a role
// change. The single-shape token Usage overview follows the Performance
// contract and derives its authorized dimensions without accepting `view`.
//
// start/end stay optional in the schema (rather than `.min(1)`) so the
// handler can return the canonical "start and end query parameters are
// required" message its tests assert on. The schema's job there is to
// inform the RPC client of the available fields, not duplicate the
// required-ness check.

const usageBaseQuery = {
  start: z.string().exactOptional(),
  end: z.string().exactOptional(),
  key_id: z.string().exactOptional(),
  include_key_metadata: z.string().exactOptional(),
  include_user_metadata: z.string().exactOptional(),
  view: z.enum(['all-by-user', 'self-by-key'], { error: "view must be 'all-by-user' or 'self-by-key'" }),
};

export const tokenUsageQuery = z.object(usageBaseQuery);

// Dashboard `/api/models` accepts two query knobs. `aliases=false` skips the
// alias-merge pass — the alias edit dialog and shadow detection need the
// raw real-model set. `include_unlisted=true` extends the payload with the
// addressable-but-not-listed surface (prefix-form alternates), so the alias
// dialog combobox sees every id the data-plane resolver would accept.
export const modelsQuery = z.object({
  aliases: z.enum(['true', 'false']).exactOptional(),
  include_unlisted: z.enum(['true', 'false']).exactOptional(),
});

export const webSearchUsageQuery = z.object({
  ...usageBaseQuery,
  backend: z.string().exactOptional(),
});

// A multi-select filter travels as a repeated query parameter. Hono hands one
// occurrence through as a bare string and several as an array, so each filter
// reads through this single coercion into the list shape the handler wants.
// Empty occurrences represent an unset filter and are discarded before item
// validation.
const filterValues = (item: z.ZodType<string, string>) =>
  z.union([z.string(), z.array(z.string())])
    .transform(value => (typeof value === 'string' ? [value] : value).filter(Boolean))
    .pipe(z.array(item))
    .exactOptional();

// User ids are auto-increment starting at 1, so zero and leading-zero forms
// can never resolve and are rejected up front rather than silently returning
// an empty result.
const filterUserId = z.string().regex(/^[1-9]\d*$/, 'filter_user_id must be a positive integer');
const filterTokenUsageOverviewUserId = z.union([
  z.literal(String(tokenUsageUnattributedUserId)),
  filterUserId,
]);

const telemetryOverviewQuery = {
  start: z.string().exactOptional(),
  end: z.string().exactOptional(),
  bucket: z.custom<TelemetryBucketGranularity>(isTelemetryBucketGranularity, 'Invalid telemetry bucket granularity').exactOptional(),
  timezone: z.string().exactOptional(),
  timezone_offset_minutes: z.string().exactOptional(),
  // Cross-cutting filters applied to raw records before aggregation. Values
  // within one filter are OR'd, and the filters themselves AND together.
  filter_model: filterValues(z.string()),
  filter_upstream: filterValues(z.string()),
  filter_user_id: filterValues(filterUserId),
  filter_key_id: filterValues(z.string()),
};

export const codexModelsQuery = z.object({
  scoped: z.enum(['true']).exactOptional(),
  upstream_id: filterValues(z.string().min(1)),
});

export const tokenUsageOverviewQuery = z.object({
  ...telemetryOverviewQuery,
  format: z.literal('fixed-buckets'),
  // Token Usage overview exposes unattributed hard-deleted-key records through
  // the synthetic user bucket.
  filter_user_id: filterValues(filterTokenUsageOverviewUserId),
  group_by: z.enum(['keyId', 'userId', 'model', 'upstream']).exactOptional(),
  cursor: z.string().max(13).exactOptional(),
});

const performanceDimension = z.enum(['keyId', 'userId', 'model', 'upstream', 'operation', 'runtimeLocation']).exactOptional();

export const performanceQuery = z.object({
  ...telemetryOverviewQuery,
  group_by: performanceDimension,
  format: z.literal('buckets').exactOptional(),
  dimension: performanceDimension,
  cursor: z.string().max(13).exactOptional(),
  filter_operation: filterValues(z.string()),
  filter_runtime_location: filterValues(z.string()),
});

export const upstreamMetricsQuery = z.object({
  upstream_id: z.string().min(1),
  start: z.string().regex(/^-?\d+$/).transform(Number).pipe(z.number().int()),
  end: z.string().regex(/^-?\d+$/).transform(Number).pipe(z.number().int()),
  step: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive()),
}).refine(query => query.end > query.start, { message: 'Metrics interval end must be later than start' });
