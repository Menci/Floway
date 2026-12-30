import { z } from 'zod';

import { parseNonNegativeDecimalString } from '@floway-dev/pricing';
import { DECISION_PROTOCOLS } from '@floway-dev/protocols/decision';
import { RERANK_PROTOCOLS } from '@floway-dev/protocols/rerank';
import {
  normalizeDisabledPublicModelIds,
  parseOptionOverridesWire,
  UPSTREAM_HUE_DEGREES,
  type UpstreamOptionOverrides,
} from '@floway-dev/upstream';
import {
  kindForEndpoints,
  MODEL_KINDS,
  MODEL_PREFIX_MAX_LENGTH,
  MODEL_PREFIX_REGEX,
  validateOutputModalitiesForEndpoints,
} from '@floway-dev/upstream-shared';

// Reuse the runtime parseOptionOverridesWire so unknown-id and type errors
// carry the canonical messages. The transform keeps the schema-validated
// output typed as UpstreamOptionOverrides for the RPC client. An exact-optional
// key runs its schema even when absent and keeps the key unless that schema
// rejects `undefined`, so the guard ahead of the transform does that rejecting.
// https://github.com/colinhacks/zod/issues/6236
export const optionOverridesSchema = z.unknown().refine(value => value !== undefined).transform((value, ctx): UpstreamOptionOverrides => {
  try {
    return parseOptionOverridesWire(value);
  } catch (e) {
    ctx.issues.push({ code: 'custom', message: e instanceof Error ? e.message : String(e), input: value });
    return z.NEVER;
  }
});

// Like option_overrides, the disabled-models field normalizes at the API edge so a
// create/update response echoes exactly what gets persisted (trimmed, de-duped).
// There is no id allowlist to enforce — any string is a legal public model id —
// so this only trims and de-dupes rather than rejecting unknown ids.
export const disabledPublicModelIdsSchema = z.array(z.string()).transform(normalizeDisabledPublicModelIds);

// The structured endpoint capability map, shared by per-model config and the
// custom upstream-level fallback. A present key declares the endpoint is served.
// One concept, all endpoints — the runtime validators enforce presence/emptiness
// rules.
export const modelEndpointsSchema = z.object({
  openaiCompletions: z.object({}).exactOptional(),
  openaiChatCompletions: z.object({}).exactOptional(),
  openaiResponses: z.object({}).exactOptional(),
  anthropicMessages: z.object({}).exactOptional(),
  geminiGenerateContent: z.object({}).exactOptional(),
  openaiEmbeddings: z.object({}).exactOptional(),
  openaiImagesGenerations: z.object({}).exactOptional(),
  openaiImagesEdits: z.object({}).exactOptional(),
  openaiAudioSpeech: z.object({}).exactOptional(),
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
  r => !r.supported.some(eff => eff.toLowerCase() === 'none'),
  { message: 'effort.supported must not include "none"; declare reasoning.can_disable' },
).refine(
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
  can_disable: z.literal(true).exactOptional(),
}).refine(
  r => r.effort !== undefined || r.budget_tokens !== undefined || r.adaptive !== undefined,
  { message: 'reasoning must have at least one of effort, budget_tokens, adaptive' },
);

export const generationSchema = z.object({
  modalities: modalitiesSchema.exactOptional(),
  // A real boolean, unlike reasoning.adaptive / reasoning.can_disable: false is
  // the upstream stating it rejects detail 'original', not the absence of a
  // statement.
  image_detail_original: z.boolean().exactOptional(),
  reasoning: reasoningSchema.exactOptional(),
});

// Shared limits shape used by both the upstream-model schema and the
// alias's announced-metadata override.
export const limitsSchema = z.object({
  max_context_window_tokens: z.number().exactOptional(),
  max_prompt_tokens: z.number().exactOptional(),
  max_output_tokens: z.number().exactOptional(),
});

const opaqueBlobCompatibilityScopeSchema = z.object({
  bindToUpstream: z.boolean(),
  key: z.string().min(1).exactOptional(),
}).strict();

// Mirrors the runtime UpstreamModelConfig in @floway-dev/upstream.
// Manual-model upstreams share this per-model entry; the canonical per-model
// endpoint validation lives in the owning upstream's runtime validator.
export const upstreamModelSchema = z.object({
  upstreamModelId: z.string().min(1),
  publicModelId: z.string().exactOptional(),
  kind: z.enum(MODEL_KINDS).exactOptional(),
  endpoints: modelEndpointsSchema,
  rerankTarget: z.object({
    protocol: z.enum(RERANK_PROTOCOLS),
    path: z.string().exactOptional(),
  }).strict().exactOptional(),
  decisionTarget: z.object({
    protocol: z.enum(DECISION_PROTOCOLS),
    path: z.string().exactOptional(),
  }).strict().exactOptional(),
  display_name: z.string().exactOptional(),
  pricing: z.object({
    entries: z.array(z.object({
      selector: z.record(z.string(), z.unknown()).exactOptional(),
      rates: z.object(pricingMetricShape).strict(),
    }).strict()).min(1),
  }).strict().exactOptional(),
  optionOverrides: optionOverridesSchema.exactOptional(),
  limits: limitsSchema.exactOptional(),
  generation: generationSchema.exactOptional(),
  opaqueBlobCompatibilityScope: opaqueBlobCompatibilityScopeSchema.exactOptional(),
}).refine(
  m => m.generation === undefined || m.kind === undefined || m.kind === 'generation',
  { message: "generation metadata only allowed when kind === 'generation'", path: ['generation'] },
).superRefine((m, ctx) => {
  if (m.generation?.modalities === undefined) return;
  const violation = validateOutputModalitiesForEndpoints(m.endpoints, m.generation.modalities.output);
  if (violation === 'missing-image-output') {
    ctx.addIssue({
      code: 'custom',
      message: "OpenAI image endpoints require 'image' output modality",
      path: ['generation', 'modalities', 'output'],
    });
  } else if (violation === 'unexpected-text-output') {
    ctx.addIssue({
      code: 'custom',
      message: "OpenAI image-only endpoints cannot declare 'text' output modality",
      path: ['generation', 'modalities', 'output'],
    });
  }
}).refine(
  m => kindForEndpoints(m.endpoints) !== 'rerank' || m.rerankTarget !== undefined,
  { message: 'rerankTarget is required when endpoints select rerank', path: ['rerankTarget'] },
).refine(
  m => m.rerankTarget === undefined || kindForEndpoints(m.endpoints) === 'rerank',
  { message: 'rerankTarget is only allowed when endpoints select rerank', path: ['rerankTarget'] },
).refine(
  m => m.decisionTarget === undefined || kindForEndpoints(m.endpoints) === 'decision',
  { message: 'decisionTarget is only allowed when endpoints select decision', path: ['decisionTarget'] },
);

// Per-upstream proxy fallback list. Each entry is an object with a required
// `id` (a proxy id known to the proxies repo, or a built-in direct transport)
// and an optional `colos` whitelist of location tags (Cloudflare colos / the
// Node `RUNTIME_LOCATION` env var).
export const proxyFallbackListSchema = z.array(z.object({
  id: z.string().min(1),
  colos: z.array(z.string().min(1)).min(1).exactOptional(),
}));

const addressableFormSchema = z.enum(['unprefixed', 'prefixed']);

export const modelPrefixSchema = z.object({
  prefix: z.string().max(MODEL_PREFIX_MAX_LENGTH).regex(MODEL_PREFIX_REGEX, 'must end with / and use letters, digits, dot, dash, underscore, or slash'),
  addressable: z.array(addressableFormSchema).nonempty(),
  listed: z.array(addressableFormSchema),
}).nullable();

// The badge hue, an OKLCH hue angle. Half-open at the top because 360° and 0°
// are the same angle and storing both would let two rows carry one hue under
// two names.
export const upstreamHueSchema = z.number().int().min(0).max(UPSTREAM_HUE_DEGREES - 1);

export const upstreamBaseFields = {
  name: z.string().min(1),
  enabled: z.boolean().exactOptional(),
  usage_refresh_interval_minutes: z.number().int().nonnegative().exactOptional(),
  sort_order: z.never({ error: 'New upstreams always append after the current order.' }).exactOptional(),
  option_overrides: optionOverridesSchema.exactOptional(),
  disabled_public_model_ids: disabledPublicModelIdsSchema.exactOptional(),
  proxy_fallback_list: proxyFallbackListSchema.exactOptional(),
  model_prefix: modelPrefixSchema.exactOptional(),
  hue: upstreamHueSchema,
};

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

export const recordOnlyBody = z.object({ record: upstreamRecordEnvelope });

// Shared authorize-url contract for OAuth/setup-token authorize-url endpoints:
// the draft record plus the SPA-held PKCE challenge/state pair.
export const oauthAuthorizeUrlBody = z.object({
  record: upstreamRecordEnvelope,
  challenge: z.string().min(1),
  state: z.string().min(1),
});
