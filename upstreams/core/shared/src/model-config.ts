import { kindForEndpoints, MODEL_KINDS, type ModelEndpointKey, type ModelEndpoints, type ModelKind } from './endpoints.ts';
import {
  validateOutputModalitiesForEndpoints,
  type DecisionTarget,
  type GenerationModelInfo,
  type Modality,
  type ModelLimits,
  type OpaqueBlobCompatibilityScope,
  type RerankTarget,
} from './model.ts';
import { type UpstreamOptionOverrides, validateOptionOverridesRecord } from './options.ts';
import { validateUpstreamPath } from './url.ts';
import {
  BILLING_METRICS,
  canonicalizePricingSelector,
  parseNonNegativeDecimalString,
  validateModelPricing,
  type BillingMetric,
  type ModelPricing,
  type PriceVector,
  type PricingSelector,
} from '@floway-dev/pricing';
import { DECISION_PROTOCOLS, type DecisionProtocol } from '@floway-dev/protocols/decision';
import { RERANK_PROTOCOLS, type RerankProtocol } from '@floway-dev/protocols/rerank';

// One model row on an upstream. A row's kind names the source of its config,
// not its shape — both kinds are this interface:
//   • Manual — an entry of the upstream's persisted `config.models[]`. The
//     operator authored it, PATCH persists it, and `modelsField` below is its
//     validator.
//   • Auto — the live projection of an upstream's own emission, rendered by
//     the saved-refresh or draft-preview catalog operation. Read-only; it
//     never persists as operator configuration.
export interface UpstreamModelConfig {
  // Mirrors of fields that flow through to PublicModel (snake_case for parity).
  kind: ModelKind;
  endpoints: ModelEndpoints;
  display_name?: string;
  limits?: ModelLimits;
  pricing?: ModelPricing;
  generation?: GenerationModelInfo;
  rerankTarget?: RerankTarget;
  decisionTarget?: DecisionTarget;
  opaqueBlobCompatibilityScope?: OpaqueBlobCompatibilityScope;
  // Floway-internal (camelCase, not surfaced on PublicModel).
  upstreamModelId: string;
  publicModelId?: string;
  // Layer 3 in resolveEffectiveOptions for a manual row: operator-declared
  // per-model override, applied on top of the upstream default +
  // operator upstream override. Absent / `{}` = no per-model override
  // (pure inherit). The auto-row counterpart is
  // `UpstreamModel.optionOverrides`, sourced from the upstream's per-model
  // rule rather than an operator-authored config row.
  optionOverrides?: UpstreamOptionOverrides;
}

// The public catalog id a model is exposed under: an explicit override when set,
// otherwise the upstream id itself.
export const publicModelId = (model: UpstreamModelConfig): string => {
  const configured = model.publicModelId?.trim();
  return configured && configured.length > 0 ? configured : model.upstreamModelId;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const nonEmptyStringField = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`Malformed ${label}: must be a non-empty string`);
  return value;
};

export const optionalStringField = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Malformed ${label}: must be a string`);
  return value;
};

const MODEL_ENDPOINT_KEYS: ReadonlySet<ModelEndpointKey> = new Set<ModelEndpointKey>([
  'openaiCompletions', 'openaiChatCompletions', 'openaiResponses', 'anthropicMessages', 'geminiGenerateContent', 'openaiEmbeddings', 'openaiImagesGenerations', 'openaiImagesEdits', 'rerank', 'openaiAudioSpeech', 'openaiAudioTranscriptions', 'decision',
]);

// The structured per-model capability map. A present key declares the model is
// served by that endpoint; the empty value object is a placeholder reserved
// for future per-endpoint sub-capabilities. `allowEmpty` is set for the
// upstream-level fallback map (an upstream may serve only kind-derived
// embedding/image/transcription models or manual rerank models and declare no
// chat endpoint).
export const endpointsField = (value: unknown, label: string, options: { allowEmpty?: boolean } = {}): ModelEndpoints => {
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  const endpoints: ModelEndpoints = {};
  for (const [key, sub] of Object.entries(value)) {
    if (!MODEL_ENDPOINT_KEYS.has(key as ModelEndpointKey)) throw new Error(`Malformed ${label}: unsupported endpoint ${key}`);
    if (!isRecord(sub)) throw new Error(`Malformed ${label}.${key}: must be an object`);
    endpoints[key as ModelEndpointKey] = {};
  }
  if (!options.allowEmpty && Object.keys(endpoints).length === 0) throw new Error(`Malformed ${label}: must declare at least one endpoint`);
  return endpoints;
};

const finiteNumberField = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Malformed ${label}: must be a finite number`);
  return value;
};

const optionalMetadataRecord = (value: unknown, label: string): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  return value;
};

const limitsField = (value: unknown, label: string): ModelLimits | undefined => {
  const record = optionalMetadataRecord(value, label);
  if (!record) return undefined;
  return {
    ...(record.max_context_window_tokens !== undefined ? { max_context_window_tokens: finiteNumberField(record.max_context_window_tokens, `${label}.max_context_window_tokens`) } : {}),
    ...(record.max_prompt_tokens !== undefined ? { max_prompt_tokens: finiteNumberField(record.max_prompt_tokens, `${label}.max_prompt_tokens`) } : {}),
    ...(record.max_output_tokens !== undefined ? { max_output_tokens: finiteNumberField(record.max_output_tokens, `${label}.max_output_tokens`) } : {}),
  };
};

const optionOverridesField = (value: unknown, label: string): UpstreamOptionOverrides | undefined => {
  if (value === undefined) return undefined;
  return validateOptionOverridesRecord(value, {
    notObject: `Malformed ${label}: must be an object`,
    invalidValue: (id, reason) => `Malformed ${label}.${id}: ${reason}`,
    unknownIds: ids => `Malformed ${label}: unknown option ids: ${ids.join(', ')}`,
  });
};

export const pricingField = (value: unknown, label: string): ModelPricing | undefined => {
  const record = optionalMetadataRecord(value, label);
  if (!record) return undefined;
  const unknownPricingKeys = Object.keys(record).filter(key => key !== 'entries');
  if (unknownPricingKeys.length > 0) throw new Error(`Malformed ${label}: unknown fields: ${unknownPricingKeys.join(', ')}`);
  if (!Array.isArray(record.entries) || record.entries.length === 0) throw new Error(`Malformed ${label}.entries: must be a non-empty array`);

  const entries = record.entries.map((rawEntry, index) => {
    if (!isRecord(rawEntry)) throw new Error(`Malformed ${label}.entries[${index}]: must be an object`);
    const unknownEntryKeys = Object.keys(rawEntry).filter(key => key !== 'selector' && key !== 'rates');
    if (unknownEntryKeys.length > 0) throw new Error(`Malformed ${label}.entries[${index}]: unknown fields: ${unknownEntryKeys.join(', ')}`);
    const selectorRecord = rawEntry.selector === undefined ? undefined : optionalMetadataRecord(rawEntry.selector, `${label}.entries[${index}].selector`);
    let selector: PricingSelector;
    try {
      selector = canonicalizePricingSelector(selectorRecord as PricingSelector | undefined);
    } catch (cause) {
      throw new Error(`Malformed ${label}.entries[${index}].selector: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
    if (!isRecord(rawEntry.rates)) throw new Error(`Malformed ${label}.entries[${index}].rates: must be an object`);
    const unknownRateKeys = Object.keys(rawEntry.rates).filter(key => !BILLING_METRICS.includes(key as BillingMetric));
    if (unknownRateKeys.length > 0) throw new Error(`Malformed ${label}.entries[${index}].rates: unknown metrics: ${unknownRateKeys.join(', ')}`);
    const rates: PriceVector = {};
    for (const metric of BILLING_METRICS) {
      const rate = rawEntry.rates[metric];
      if (rate !== undefined) rates[metric] = parseNonNegativeDecimalString(rate, `${label}.entries[${index}].rates.${metric}`);
    }
    return { ...(Object.keys(selector).length > 0 ? { selector } : {}), rates };
  });
  const pricing = { entries };
  try {
    validateModelPricing(pricing);
  } catch (cause) {
    throw new Error(`Malformed ${label}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  return pricing;
};

const RERANK_PROTOCOL_SET: ReadonlySet<RerankProtocol> = new Set(RERANK_PROTOCOLS);
const DECISION_PROTOCOL_SET: ReadonlySet<DecisionProtocol> = new Set(DECISION_PROTOCOLS);

const modalityArrayField = <M extends string>(value: unknown, label: string, allowed: readonly M[]): readonly M[] => {
  if (!Array.isArray(value)) throw new Error(`Malformed ${label}: must be an array`);
  const out: M[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !allowed.includes(entry as M)) {
      throw new Error(`Malformed ${label}: unknown modality ${JSON.stringify(entry)}`);
    }
    if (!out.includes(entry as M)) out.push(entry as M);
  }
  if (out.length === 0) throw new Error(`Malformed ${label}: must have at least one modality`);
  return out;
};

const optionalNonNegativeIntField = (value: unknown, label: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Malformed ${label}: must be a non-negative integer`);
  }
  return value;
};

const reasoningField = (value: unknown, label: string): NonNullable<GenerationModelInfo['reasoning']> => {
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);

  const result: NonNullable<GenerationModelInfo['reasoning']> = {};

  if (value.effort !== undefined) {
    if (!isRecord(value.effort)) throw new Error(`Malformed ${label}.effort: must be an object`);
    if (!Array.isArray(value.effort.supported)) throw new Error(`Malformed ${label}.effort.supported: must be an array`);
    const supported: string[] = [];
    for (const eff of value.effort.supported) {
      if (typeof eff !== 'string' || eff.length === 0) throw new Error(`Malformed ${label}.effort.supported: every entry must be a non-empty string`);
      if (eff.toLowerCase() === 'none') throw new Error(`Malformed ${label}.effort.supported: "none" is declared via ${label}.can_disable`);
      if (!supported.includes(eff)) supported.push(eff);
    }
    if (supported.length === 0) throw new Error(`Malformed ${label}.effort.supported: must have at least one entry`);
    if (typeof value.effort.default !== 'string' || value.effort.default.length === 0) {
      throw new Error(`Malformed ${label}.effort.default: must be a non-empty string`);
    }
    if (!supported.includes(value.effort.default)) {
      throw new Error(`Malformed ${label}.effort.default: ${JSON.stringify(value.effort.default)} not in effort.supported`);
    }
    result.effort = { supported, default: value.effort.default };
  }

  if (value.budget_tokens !== undefined) {
    if (!isRecord(value.budget_tokens)) throw new Error(`Malformed ${label}.budget_tokens: must be an object`);
    const min = optionalNonNegativeIntField(value.budget_tokens.min, `${label}.budget_tokens.min`);
    const max = optionalNonNegativeIntField(value.budget_tokens.max, `${label}.budget_tokens.max`);
    if (min !== undefined && max !== undefined && max < min) {
      throw new Error(`Malformed ${label}.budget_tokens: max must be >= min`);
    }
    result.budget_tokens = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
  }

  if (value.adaptive !== undefined) {
    if (typeof value.adaptive !== 'boolean') throw new Error(`Malformed ${label}.adaptive: must be a boolean`);
    // Strip false — semantically equivalent to absent.
    if (value.adaptive) result.adaptive = true;
  }

  if (value.can_disable !== undefined) {
    if (typeof value.can_disable !== 'boolean') throw new Error(`Malformed ${label}.can_disable: must be a boolean`);
    // Strip false — semantically equivalent to absent.
    if (value.can_disable) result.can_disable = true;
  }

  if (result.effort === undefined && result.budget_tokens === undefined && result.adaptive === undefined) {
    throw new Error(`Malformed ${label}: must have at least one of effort, budget_tokens, adaptive`);
  }

  return result;
};

export const generationField = (value: unknown, label: string): GenerationModelInfo | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  const out: GenerationModelInfo = {};
  if (value.modalities !== undefined) {
    if (!isRecord(value.modalities)) throw new Error(`Malformed ${label}.modalities: must be an object`);
    out.modalities = {
      input: modalityArrayField(value.modalities.input, `${label}.modalities.input`, ['text', 'image', 'audio'] as const),
      output: modalityArrayField<Modality>(value.modalities.output, `${label}.modalities.output`, ['text', 'image']),
    };
  }
  if (value.image_detail_original !== undefined) {
    if (typeof value.image_detail_original !== 'boolean') {
      throw new Error(`Malformed ${label}.image_detail_original: must be a boolean`);
    }
    // Unlike reasoning.adaptive / reasoning.can_disable, false is a fact about the
    // upstream rather than the absence of one, so it round-trips as false.
    out.image_detail_original = value.image_detail_original;
  }
  if (value.reasoning !== undefined) out.reasoning = reasoningField(value.reasoning, `${label}.reasoning`);
  if (out.modalities === undefined && out.image_detail_original === undefined && out.reasoning === undefined) return undefined;
  return out;
};

// An omitted kind derives from endpoints. Explicit legacy values remain
// round-trippable even when they disagree; UpstreamModel projection derives
// the effective runtime kind from endpoints. The editor writes them
// consistently for newly authored rows.
const kindField = (value: unknown, endpoints: ModelEndpoints, label: string): ModelKind => {
  if (value === undefined) return kindForEndpoints(endpoints);
  if (typeof value !== 'string' || !(MODEL_KINDS as readonly string[]).includes(value)) {
    throw new Error(`Malformed ${label}: must be one of ${MODEL_KINDS.join(', ')}`);
  }
  return value as ModelKind;
};

const rerankTargetField = (value: unknown, label: string): RerankTarget | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  if (typeof value.protocol !== 'string' || !RERANK_PROTOCOL_SET.has(value.protocol as RerankProtocol)) {
    throw new Error(`Malformed ${label}.protocol: unsupported rerank protocol ${JSON.stringify(value.protocol)}`);
  }
  if (value.path === undefined) return { protocol: value.protocol as RerankProtocol };
  const path = validateUpstreamPath(value.path, `${label}.path`);
  if (!path.ok) throw new Error(path.error);
  return { protocol: value.protocol as RerankProtocol, path: path.value };
};

const decisionTargetField = (value: unknown, label: string): DecisionTarget | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  const unknownKeys = Object.keys(value).filter(key => key !== 'protocol' && key !== 'path');
  if (unknownKeys.length > 0) throw new Error(`Malformed ${label}: unknown fields: ${unknownKeys.join(', ')}`);
  if (typeof value.protocol !== 'string' || !DECISION_PROTOCOL_SET.has(value.protocol as DecisionProtocol)) {
    throw new Error(`Malformed ${label}.protocol: unsupported decision protocol ${JSON.stringify(value.protocol)}`);
  }
  const path = value.path === undefined ? undefined : validateUpstreamPath(value.path, `${label}.path`);
  if (path !== undefined && !path.ok) throw new Error(path.error);
  return {
    protocol: value.protocol as DecisionProtocol,
    ...(path === undefined ? {} : { path: path.value }),
  };
};

export const opaqueBlobCompatibilityScopeField = (value: unknown, label: string): OpaqueBlobCompatibilityScope | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  const unknownKeys = Object.keys(value).filter(key => key !== 'bindToUpstream' && key !== 'key');
  if (unknownKeys.length > 0) throw new Error(`Malformed ${label}: unknown fields: ${unknownKeys.join(', ')}`);
  if (typeof value.bindToUpstream !== 'boolean') throw new Error(`Malformed ${label}.bindToUpstream: must be a boolean`);
  return {
    bindToUpstream: value.bindToUpstream,
    ...(value.key !== undefined ? { key: nonEmptyStringField(value.key, `${label}.key`) } : {}),
  };
};

const modelField = (value: unknown, label: string): UpstreamModelConfig => {
  if (!isRecord(value)) throw new Error(`Malformed ${label}: must be an object`);
  const pricing = pricingField(value.pricing, `${label}.pricing`);
  const endpoints = endpointsField(value.endpoints, `${label}.endpoints`);
  const kind = kindField(value.kind, endpoints, `${label}.kind`);
  const effectiveKind = kindForEndpoints(endpoints);
  const generation = generationField(value.generation, `${label}.generation`);
  const rerankTarget = rerankTargetField(value.rerankTarget, `${label}.rerankTarget`);
  const decisionTarget = decisionTargetField(value.decisionTarget, `${label}.decisionTarget`);
  if (generation !== undefined && kind !== 'generation') {
    throw new Error(`Malformed ${label}: generation field is only allowed when kind === 'generation'`);
  }
  if (generation?.modalities !== undefined) {
    const violation = validateOutputModalitiesForEndpoints(endpoints, generation.modalities.output);
    if (violation === 'missing-image-output') {
      throw new Error(`Malformed ${label}.generation.modalities.output: OpenAI image endpoints require 'image' output modality`);
    }
    if (violation === 'unexpected-text-output') {
      throw new Error(`Malformed ${label}.generation.modalities.output: OpenAI image-only endpoints cannot declare 'text' output modality`);
    }
  }
  if (effectiveKind === 'rerank' && rerankTarget === undefined) {
    throw new Error(`Malformed ${label}: rerankTarget is required when endpoints select rerank`);
  }
  if (effectiveKind !== 'rerank' && rerankTarget !== undefined) {
    throw new Error(`Malformed ${label}: rerankTarget is only allowed when endpoints select rerank`);
  }
  if (effectiveKind !== 'decision' && decisionTarget !== undefined) {
    throw new Error(`Malformed ${label}: decisionTarget is only allowed when endpoints select decision`);
  }
  const displayName = optionalStringField(value.display_name, `${label}.display_name`);
  const limits = limitsField(value.limits, `${label}.limits`);
  const opaqueBlobCompatibilityScope = opaqueBlobCompatibilityScopeField(value.opaqueBlobCompatibilityScope, `${label}.opaqueBlobCompatibilityScope`);
  const upstreamModelId = nonEmptyStringField(value.upstreamModelId, `${label}.upstreamModelId`);
  const configuredPublicModelId = optionalStringField(value.publicModelId, `${label}.publicModelId`);
  const optionOverrides = optionOverridesField(value.optionOverrides, `${label}.optionOverrides`);
  return {
    kind,
    endpoints,
    ...(displayName !== undefined ? { display_name: displayName } : {}),
    ...(limits !== undefined ? { limits } : {}),
    ...(pricing ? { pricing } : {}),
    ...(generation ? { generation } : {}),
    ...(rerankTarget ? { rerankTarget } : {}),
    ...(decisionTarget ? { decisionTarget } : {}),
    ...(opaqueBlobCompatibilityScope !== undefined ? { opaqueBlobCompatibilityScope } : {}),
    upstreamModelId,
    ...(configuredPublicModelId !== undefined ? { publicModelId: configuredPublicModelId } : {}),
    ...(optionOverrides !== undefined ? { optionOverrides } : {}),
  };
};

export const modelsField = (value: unknown, upstreamLabel: string): UpstreamModelConfig[] => {
  if (!Array.isArray(value)) throw new Error(`Malformed ${upstreamLabel} upstream config: models must be an array`);
  return value.map((entry, i) => modelField(entry, `${upstreamLabel} models[${i}]`));
};
