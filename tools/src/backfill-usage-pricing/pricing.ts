import { ToolError } from './errors.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import {
  canonicalPricingSelectorKey,
  type ModelPricing,
  type PriceVector,
  validateModelPricing,
} from '@floway-dev/pricing';
import { assertUpstreamKind, isRecord, pricingField, publicModelId, type UpstreamModelConfig, type UpstreamKind } from '@floway-dev/upstream';
import { pricingForChatGPTPublicModelId } from '@floway-dev/upstream-chatgpt';
import { pricingForClaudeCodePublicModelId } from '@floway-dev/upstream-claude-code';
import { pricingForCopilotPublicModelId } from '@floway-dev/upstream-copilot';
import { pricingForKimiCodePublicModelId } from '@floway-dev/upstream-kimi-code';
import { pricingForOllamaModelId } from '@floway-dev/upstream-ollama';

const CATALOG_HARD_TTL_MS = 24 * 60 * 60 * 1000;

export interface StoredUpstream {
  id: string;
  kind: string;
  configJson: string;
  manualModels: readonly UpstreamModelConfig[];
  modelsCacheRevision: number | null;
  modelsCacheFetchedAt: number | null;
  cachedModelJsons: readonly string[];
}

export type PricingResolution =
  | { status: 'priced'; pricing: ModelPricing; source: string; guardsModelsCache: boolean }
  | { status: 'unpriced'; source: string; guardsModelsCache: boolean }
  | { status: 'unavailable'; reason: string };

const parsedJson = (raw: string, label: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new ToolError('stored-json', `${label} is malformed`, 1, { cause });
  }
};

const matchingManualModels = (upstream: StoredUpstream, model: string): UpstreamModelConfig[] =>
  upstream.manualModels.filter(entry => publicModelId(entry) === model);

const customModelsFetchEnabled = (upstream: StoredUpstream): boolean => {
  const config = parsedJson(upstream.configJson, `Upstream ${upstream.id} config_json`);
  if (!isRecord(config) || config.modelsFetch === undefined) return true;
  if (!isRecord(config.modelsFetch) || typeof config.modelsFetch.enabled !== 'boolean') {
    throw new ToolError('custom-models-fetch', `Custom upstream ${upstream.id} has malformed modelsFetch config`, 1);
  }
  return config.modelsFetch.enabled;
};

const staticResolution = (pricing: ModelPricing | null, source: string): PricingResolution =>
  pricing === null
    ? { status: 'unpriced', source, guardsModelsCache: false }
    : { status: 'priced', pricing, source, guardsModelsCache: false };

const customCacheResolution = (
  upstream: StoredUpstream,
  model: string,
  now: number,
): PricingResolution => {
  if (upstream.modelsCacheFetchedAt === null) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} has no stored model catalog` };
  }
  if (upstream.modelsCacheRevision !== MODEL_CATALOG_REVISION) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} has no current stored model catalog` };
  }
  if (!Number.isFinite(upstream.modelsCacheFetchedAt) || now - upstream.modelsCacheFetchedAt >= CATALOG_HARD_TTL_MS) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} model catalog is older than 24 hours` };
  }
  if (upstream.cachedModelJsons.length === 0) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} catalog does not contain ${model}` };
  }
  if (upstream.cachedModelJsons.length > 1) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} catalog contains multiple entries for ${model}` };
  }
  const cached = parsedJson(upstream.cachedModelJsons[0]!, `Upstream ${upstream.id} upstream_models.model_json`);
  if (!isRecord(cached) || cached.id !== model) {
    return { status: 'unavailable', reason: `Custom upstream ${upstream.id} catalog does not contain ${model}` };
  }
  const pricing = pricingField(cached.pricing, `custom upstream ${upstream.id} cached model ${model}.pricing`);
  return pricing === undefined
    ? { status: 'unpriced', source: `upstream:${upstream.id}:models-cache`, guardsModelsCache: true }
    : { status: 'priced', pricing, source: `upstream:${upstream.id}:models-cache`, guardsModelsCache: true };
};

export const resolveUsagePricing = (
  upstream: StoredUpstream,
  model: string,
  now = Date.now(),
): PricingResolution => {
  const kind: UpstreamKind = assertUpstreamKind(upstream.kind);
  const manuals = matchingManualModels(upstream, model);
  const manual = manuals[0];
  switch (kind) {
  case 'azure':
    if (manuals.length > 1) return { status: 'unavailable', reason: `Azure config contains multiple manual models for ${model}` };
    if (manual === undefined) return { status: 'unavailable', reason: `Azure config no longer contains model ${model}` };
    return staticResolution(manual.pricing ?? null, `upstream:${upstream.id}:config`);
  case 'vertex':
    if (manuals.length > 1) return { status: 'unavailable', reason: `Vertex config contains multiple manual models for ${model}` };
    if (manual === undefined) return { status: 'unavailable', reason: `Vertex config no longer contains model ${model}` };
    return staticResolution(manual.pricing ?? null, `upstream:${upstream.id}:config`);
  case 'custom':
    if (manuals.length > 1) return { status: 'unavailable', reason: `Custom config contains multiple manual models for ${model}` };
    if (manual?.pricing !== undefined) return staticResolution(manual.pricing, `upstream:${upstream.id}:config`);
    if (!customModelsFetchEnabled(upstream)) {
      return manual === undefined
        ? { status: 'unavailable', reason: `Custom config no longer contains model ${model}` }
        : { status: 'unpriced', source: `upstream:${upstream.id}:config`, guardsModelsCache: false };
    }
    return customCacheResolution(upstream, model, now);
  case 'ollama':
    if (manuals.length > 1) return { status: 'unavailable', reason: `Ollama config contains multiple manual models for ${model}` };
    if (manual?.pricing !== undefined) return staticResolution(manual.pricing, `upstream:${upstream.id}:config`);
    return staticResolution(pricingForOllamaModelId(manual?.upstreamModelId ?? model), 'upstream:ollama');
  case 'kimi-code':
    return staticResolution(pricingForKimiCodePublicModelId(model), 'upstream:kimi-code');
  case 'copilot':
    return staticResolution(pricingForCopilotPublicModelId(model), 'upstream:copilot');
  case 'chatgpt':
    return staticResolution(pricingForChatGPTPublicModelId(model), 'upstream:chatgpt');
  case 'claude-code':
    return staticResolution(pricingForClaudeCodePublicModelId(model), 'upstream:claude-code');
  default:
    kind satisfies never;
    throw new Error(`Unhandled upstream kind: ${kind as string}`);
  }
};

export const ratesForStoredSelector = (
  pricing: ModelPricing,
  selectorKey: string,
): { exact: boolean; rates: PriceVector | null } => {
  validateModelPricing(pricing);
  const exact = pricing.entries.find(entry => canonicalPricingSelectorKey(entry.selector) === selectorKey);
  if (exact !== undefined) return { exact: true, rates: exact.rates };
  const base = pricing.entries.find(entry => canonicalPricingSelectorKey(entry.selector) === '{}');
  return { exact: false, rates: base?.rates ?? null };
};
