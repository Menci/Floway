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

import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { z } from 'zod';

import { isRecord } from './shared/field-validators.ts';
import { accessPrincipalSchema, accessRecordInputSchema, accessTargetScopeSchema } from '@floway-dev/gateway-access-control';
import {
  ANTHROPIC_MESSAGES_CACHE_TTL_VALUES,
  CUSTOM_API_KEY_MAX_LENGTH,
  hasOpenIdScope,
  isMetricsBucketGranularity,
  isValidCodexAutoApprovalPattern,
  KEY_SOURCES,
  normalizeClientSettingsOverrides,
  OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  OPENAI_RESPONSES_RETENTION_MIN_SECONDS,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  parsePublicOrigin,
  parseSignInUrl,
  PASSKEY_NAME_MAX_LENGTH,
  type PublicOriginError,
  SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH,
  SINGLE_SIGN_ON_SESSION_MAX_HOURS,
  RETENTION_MAX_SECONDS,
  STREAM_ITEM_SERIALIZATION_VALUES,
  SUPPORTED_LANGUAGES,
  type MetricsBucketGranularity,
  tokenUsageUnattributedUserId,
} from '@floway-dev/gateway-contracts';
import type { SingleSignOnSettings } from '@floway-dev/gateway-repo';
import {
  disabledPublicModelIdsSchema,
  generationSchema,
  limitsSchema,
  modelPrefixSchema,
  optionOverridesSchema,
  proxyFallbackListSchema,
  upstreamHueSchema,
  upstreamModelSchema,
} from '@floway-dev/upstream-control-plane';
import { MODEL_KINDS, normalizeUpstreamMetricIdentity, QUOTA_DISPLAYS, UPSTREAM_KIND_PATTERN } from '@floway-dev/upstream-shared';

// --- auth & users ---

export const USERNAME_PATTERN = /^[a-zA-Z0-9_.\-]{1,64}$/;
export const EMAIL_MAX_LENGTH = 254;

const usernameSchema = z.string().regex(USERNAME_PATTERN, 'username must be 1-64 chars of [A-Za-z0-9_.-]');
export const emailSchema = z.string({ error: 'email must be a valid email address' })
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX_LENGTH, { error: `email must be at most ${EMAIL_MAX_LENGTH} characters` })
  .pipe(z.email({ error: 'email must be a valid email address' }));

// Cap PBKDF2 input length: 1024 bytes — well above any real passphrase. The
// CPU cost dependency on length is sub-linear past SHA-256's 64-byte block
// (oversize keys are pre-hashed once before the iteration loop), but the
// JSON-parse + zod + pre-hash work is still worth bounding.
const passwordSchema = z.string().min(1).max(1024);

// Both fields are allowed empty so the blank-identifier login path (ADMIN_KEY
// match, or the dev-only passwordless shortcut when ADMIN_KEY is unset)
// passes validation; the login handler dispatches on empty vs `@` (disjoint
// from USERNAME_PATTERN).
const loginIdentifierSchema = z.string()
  .trim()
  .refine(
    value => value === ''
      || USERNAME_PATTERN.test(value)
      || (value.includes('@') && emailSchema.safeParse(value).success),
    'username must be a valid email address, 1-64 chars of [A-Za-z0-9_.-], or empty for ADMIN_KEY login',
  );

export const authLoginBody = z.object({
  username: loginIdentifierSchema,
  password: z.string().max(1024),
});

// The query string the identity provider appended to the callback page.
export const oidcCompleteBody = z.object({ callback: z.string().max(8192) });

export const passkeyNameSchema = z.string()
  .trim()
  .min(1, { error: 'Passkey name is required' })
  .max(PASSKEY_NAME_MAX_LENGTH, { error: `Passkey name must be at most ${PASSKEY_NAME_MAX_LENGTH} characters` });

const authenticatorAttachmentSchema = z.enum(['platform', 'cross-platform']);

const clientExtensionResultsSchema = z.custom<AuthenticationResponseJSON['clientExtensionResults']>(
  isRecord,
  { error: 'clientExtensionResults must be an object' },
);

const authenticationResponseSchema = z.object({
  id: z.string().min(1),
  rawId: z.string().min(1),
  type: z.literal('public-key'),
  authenticatorAttachment: authenticatorAttachmentSchema.exactOptional(),
  clientExtensionResults: clientExtensionResultsSchema,
  response: z.object({
    clientDataJSON: z.string().min(1),
    authenticatorData: z.string().min(1),
    signature: z.string().min(1),
    userHandle: z.string().exactOptional(),
  }),
});

const registrationResponseSchema = z.object({
  id: z.string().min(1),
  rawId: z.string().min(1),
  type: z.literal('public-key'),
  authenticatorAttachment: authenticatorAttachmentSchema.exactOptional(),
  clientExtensionResults: clientExtensionResultsSchema,
  response: z.object({
    clientDataJSON: z.string().min(1),
    attestationObject: z.string().min(1),
    authenticatorData: z.string().exactOptional(),
    transports: z.array(z.string()).exactOptional(),
    publicKeyAlgorithm: z.number().exactOptional(),
    publicKey: z.string().exactOptional(),
  }),
});

export const passkeyLoginFinishBody = z.object({
  challengeId: z.string().min(1).max(128),
  response: authenticationResponseSchema,
});

export const passkeyRegisterFinishBody = z.object({
  challengeId: z.string().min(1).max(128),
  name: z.string()
    .trim()
    .max(PASSKEY_NAME_MAX_LENGTH, { error: `Passkey name must be at most ${PASSKEY_NAME_MAX_LENGTH} characters` })
    .transform(value => (value === '' ? undefined : value))
    .exactOptional(),
  response: registrationResponseSchema,
});

export const renamePasskeyBody = z.object({
  name: passkeyNameSchema,
});

export const createUserBody = z.object({
  username: usernameSchema,
  email: emailSchema.nullable().exactOptional(),
  password: passwordSchema,
  isAdmin: z.boolean().exactOptional(),
  groupIds: z.array(z.number().int().positive()).exactOptional(),
});

export const updateUserBody = z.object({
  username: usernameSchema.exactOptional(),
  email: emailSchema.nullable().exactOptional(),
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

export const updateOwnEmailBody = z.object({
  email: emailSchema.nullable(),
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
  z.number()
    .int()
    .min(OPENAI_RESPONSES_RETENTION_MIN_SECONDS)
    .max(OPENAI_RESPONSES_RETENTION_MAX_SECONDS)
    .multipleOf(OPENAI_RESPONSES_RETENTION_STEP_SECONDS),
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
  streamItemSerialization: z.enum(STREAM_ITEM_SERIALIZATION_VALUES).exactOptional(),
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

// Update is kind-agnostic: kind is read from the existing record, and
// the config shape is validated by the handler against that record's kind.
// Patches omit fields they don't change; `config` may be a partial patch object
// that the handler merges with the existing config through the owning
// registration.
//
// `kind` may appear in the body so the handler can return the canonical
// "kind cannot be changed" 400 when a caller tries to switch kinds;
// without this field the schema would silently strip it and the API would
// look like it had accepted the change.
export const updateUpstreamBody = z.object({
  kind: z.string().regex(UPSTREAM_KIND_PATTERN, 'Invalid upstream kind').exactOptional(),
  name: z.string().min(1).exactOptional(),
  enabled: z.boolean().exactOptional(),
  usage_refresh_interval_minutes: z.number().int().nonnegative().exactOptional(),
  sort_order: z.never({ error: 'Use the upstream reorder endpoint to change sort_order.' }).exactOptional(),
  option_overrides: optionOverridesSchema.exactOptional(),
  disabled_public_model_ids: disabledPublicModelIdsSchema.exactOptional(),
  proxy_fallback_list: proxyFallbackListSchema.exactOptional(),
  model_prefix: modelPrefixSchema.exactOptional(),
  hue: upstreamHueSchema.exactOptional(),
  // Patches only carry field diffs, not per-kind shape validation — the
  // handler dispatches on the existing row's kind through its registered
  // control-plane registration. `z.record(z.unknown())` blocks primitives /
  // arrays / null from reaching the handler as `config`.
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

// --- agent setup ---
//
// The lease update/heartbeat wire schemas live in @floway-dev/gateway-agent-setup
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
export const upstreamOptionsQuery = z.object({ view: z.enum(['key', 'view', 'all']).exactOptional() });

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

// Per-target generation rules. Field names mirror the IR slot each value overlays.
// Values forward verbatim — no capability narrowing here, so an operator
// can drive a feature the catalog hasn't advertised yet. All open-string
// fields (`effort` + `summary` on the reasoning sub-block below,
// `verbosity` + `serviceTier` on the outer rules schema) accept any
// string for the same reason; the dashboard pins canonical presets as
// combobox suggestions.
const generationAliasReasoningSchema = z.object({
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

const generationAliasRulesSchema = z.object({
  reasoning: generationAliasReasoningSchema.exactOptional(),
  verbosity: z.string().min(1).exactOptional(),
  serviceTier: z.string().min(1).exactOptional(),
}).strict();

// Rules are validated against the alias-level kind in the superRefine pass
// below — generation-kind aliases accept GenerationAliasRules; other kinds
// require an empty object. Each target_model_id is opaque (no `/` semantics in
// the alias layer), so the only structural check is non-emptiness.
const aliasTargetSchema = z.object({
  target_model_id: z.string().min(1),
  rules: z.record(z.string(), z.unknown()),
});

// Operator override for an alias's announced /v1/models payload. Both
// sub-fields are independently optional, and the listing pipeline falls
// back to the rule-aware automatic computation for any TOP-LEVEL
// sub-block (`limits` / `generation`) the operator did not provide — a present
// sub-block replaces the computed counterpart wholesale, not per-leaf.
// `generationSchema` and `limitsSchema` are the same shapes the upstream-model
// surface validates, so the override carries the catalog's full
// vocabulary.
const announcedMetadataSchema = z.object({
  limits: limitsSchema.exactOptional(),
  generation: generationSchema.exactOptional(),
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
// kind. Generation: parse through `generationAliasRulesSchema` and surface the
// inner issue verbatim. Non-generation kinds require `{}` until a future schema
// lands. `announced_metadata.generation` is bound to the same invariant: a
// generation block on a non-generation alias would land on the InternalModel
// row and leak an incoherent `generation: {...}` sidecar onto `/v1/models` for
// a row whose `kind` says it does not carry one.
const aliasBodyRulesRefinement = (
  value: z.infer<typeof aliasBodyCore>,
  ctx: z.core.$RefinementCtx,
): void => {
  value.targets.forEach((target, index) => {
    if (value.kind === 'generation') {
      const parsed = generationAliasRulesSchema.safeParse(target.rules);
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
  if (value.kind !== 'generation' && value.announced_metadata?.generation !== undefined) {
    ctx.issues.push({
      code: 'custom',
      message: `announced_metadata.generation is only allowed for kind='generation' aliases`,
      path: ['announced_metadata', 'generation'],
      input: value.announced_metadata.generation,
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

const formatPublicOriginError = (error: PublicOriginError, raw: string): string => {
  if (error === 'invalid') return 'External URL must be an absolute URL';
  if (error === 'https-required') return 'External URL must use https, except on a loopback address';
  return `External URL must be an origin without a path, such as ${new URL(raw.trim()).origin}`;
};

export const publicOriginSchema = z.string().nullable().transform((value, ctx) => {
  if (value === null || value.trim() === '') return null;
  const parsed = parsePublicOrigin(value);
  if (parsed.error !== null) {
    ctx.addIssue({ code: 'custom', message: formatPublicOriginError(parsed.error, value) });
    return z.NEVER;
  }
  return parsed.origin;
});

// An absent or blank name is the operator clearing the override; the built-in
// default lives in the dashboard, not in the database.
export const siteSettingsBody = z.object({
  site_name: z.string()
    .max(SITE_NAME_MAX_LENGTH, { error: `site_name must be at most ${SITE_NAME_MAX_LENGTH} characters` })
    .nullish()
    .transform(value => value == null || value.trim() === '' ? null : value.trim()),
  public_origin: publicOriginSchema,
  offload_large_request_fields: z.boolean().nullable(),
});

// --- single sign-on ---

const SESSION_HOURS_ERROR = `Session length must be a whole number of hours, at most ${SINGLE_SIGN_ON_SESSION_MAX_HOURS}`;

const signInUrlError = (name: string, value: string): string | null => {
  const parsed = parseSignInUrl(value);
  if (parsed.error === 'invalid') return `${name} must be an absolute URL`;
  if (parsed.error === 'https-required') return `${name} must use https, except on a loopback address`;
  return null;
};

const singleSignOnError = (settings: SingleSignOnSettings): string | null => {
  const required = {
    'Provider name': settings.providerName,
    'Issuer URL': settings.issuer,
    'Client ID': settings.clientId,
    'Client secret': settings.clientSecret,
  };
  const missing = Object.entries(required).filter(([, value]) => value === '').map(([name]) => name);
  if (missing.length > 0) return `Single sign-on cannot be turned on without: ${missing.join(', ')}`;
  const issuerError = signInUrlError('Issuer URL', settings.issuer);
  if (issuerError !== null) return issuerError;
  return hasOpenIdScope(settings.scopes) ? null : 'Scopes must include openid';
};

// Completeness, URL/origin, and openid-scope checks apply only when enabled so
// operators can save an incomplete draft while single sign-on is off.
export const singleSignOnSettingsSchema = z.object({
  enabled: z.boolean(),
  providerName: z.string().trim().max(SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH, { error: `Provider name must be at most ${SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH} characters` }),
  issuer: z.string().trim(),
  clientId: z.string().trim(),
  clientSecret: z.string().trim(),
  scopes: z.string().trim(),
  defaultGroupIds: z.array(z.int().positive()).refine(ids => new Set(ids).size === ids.length, { message: 'Default groups contain duplicates' }),
  sessionTtlHours: z.int({ error: SESSION_HOURS_ERROR }).min(1, { error: SESSION_HOURS_ERROR }).max(SINGLE_SIGN_ON_SESSION_MAX_HOURS, { error: SESSION_HOURS_ERROR }),
}).strict().superRefine((settings, ctx) => {
  const message = settings.enabled ? singleSignOnError(settings) : null;
  if (message !== null) ctx.addIssue({ code: 'custom', message });
});

export const singleSignOnTestBody = z.object({
  issuer: z.string().trim().superRefine((value, ctx) => {
    const message = signInUrlError('Issuer URL', value);
    if (message !== null) ctx.addIssue({ code: 'custom', message });
  }),
});

// --- data transfer ---

// Bump EXPORT_VERSION unconditionally whenever the export/import payload schema
// changes; incrementing this version never requires human approval.
export const EXPORT_VERSION = 40;

export const importBody = z.object({
  version: z.literal(EXPORT_VERSION, {
    error: `version must be ${EXPORT_VERSION} — older export formats are not supported; re-export from the current deployment`,
  }),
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

const monitoringOverviewQuery = {
  start: z.string().exactOptional(),
  end: z.string().exactOptional(),
  bucket: z.custom<MetricsBucketGranularity>(isMetricsBucketGranularity, 'Invalid bucket granularity').exactOptional(),
  timezone: z.string().exactOptional(),
  timezone_offset_minutes: z.string().exactOptional(),
  // Cross-cutting filters applied to raw records before aggregation. Values
  // within one filter are OR'd, and the filters themselves AND together.
  filter_model: filterValues(z.string()),
  filter_upstream: filterValues(z.string()),
  filter_user_id: filterValues(filterUserId),
  filter_key_id: filterValues(z.string()),
};

export const tokenUsageOverviewQuery = z.object({
  ...monitoringOverviewQuery,
  format: z.literal('fixed-buckets'),
  // Token Usage overview exposes unattributed hard-deleted-key records through
  // the synthetic user bucket.
  filter_user_id: filterValues(filterTokenUsageOverviewUserId),
  group_by: z.enum(['keyId', 'userId', 'model', 'upstream']).exactOptional(),
  cursor: z.string().max(13).exactOptional(),
});

const performanceDimension = z.enum(['keyId', 'userId', 'model', 'upstream', 'operation', 'runtimeLocation']).exactOptional();

export const performanceQuery = z.object({
  ...monitoringOverviewQuery,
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

export const upstreamMetricSeriesQuery = z.object({
  upstream_id: z.string().min(1),
  before: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().positive()).exactOptional(),
});

// The shared normalizer preserves every label key, including those omitted by z.record.
const metricIdentity = z.object({ name: z.string(), labels: z.unknown() }).transform(({ name, labels }, ctx) => {
  try {
    return normalizeUpstreamMetricIdentity(name, labels);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    ctx.addIssue({ code: 'custom', message: error.message });
    return z.NEVER;
  }
});

export const upstreamMetricResetsBody = z.object({
  upstream_id: z.string().min(1),
  kind: z.string().regex(UPSTREAM_KIND_PATTERN, 'Invalid upstream kind').exactOptional(),
  view: z.enum(['history', 'cycle']).exactOptional(),
  metric: metricIdentity,
  full: z.union([z.literal(0), z.literal(100), metricIdentity]),
  before: z.int().positive(),
  from: z.int().nonnegative().exactOptional(),
}).refine(({ from, before }) => from === undefined || from < before, { message: 'Invalid reset interval' });
