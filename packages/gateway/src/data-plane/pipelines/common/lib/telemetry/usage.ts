import { currentHour } from './hour.ts';
import { priceUsageQuantities, type UsageRepoSubset } from './pricing.ts';
import type { TokenUsage, UsageQuantities } from '../../../../../repo/types.ts';
import { tokenUsageQuantities } from '../../../../../repo/usage-metrics.ts';
import type { BillableUsage, PricingRuntimeFacts } from '@floway-dev/protocols/common';
import type { TelemetryModelIdentity } from '@floway-dev/upstream';

const TOKEN_USAGE_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
  'output',
  'output_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

const INPUT_TOKEN_USAGE_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

// Drop zero / undefined token categories so a usage map only carries the metrics
// actually billed. `tier` (a non-numeric service-tier marker) survives the
// filter so service-tier selector entries resolve at recording time.
export const tokenUsage = (counts: TokenUsage): TokenUsage => {
  const out: TokenUsage = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const value = counts[key] ?? 0;
    if (value > 0) out[key] = value;
  }
  if (counts.tier != null) out.tier = counts.tier;
  return out;
};

// Cache-read / cache-write token counts pulled from an OpenAI-shaped `usage`
// block. The field name and nesting depth vary by upstream; this helper
// hides the variants so the per-API extractors see a single normalized pair
// regardless of which provider answered.
//
// Cache-read candidates, in order of preference:
//   - `prompt_tokens_details.cached_tokens` — OpenAI canonical
//   - `prompt_cache_hit_tokens`             — DeepSeek
//   - `cached_tokens`                       — Moonshot / Kimi, Cohere v2, Qwen legacy
//
// Cache-write candidates, in order of preference:
//   - `prompt_tokens_details.cache_creation_input_tokens` — Anthropic-over-OpenAI
//   - `prompt_tokens_details.cache_write_tokens`           — OpenRouter
export interface OpenAICacheTokens {
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface OpenAIUsageWithCacheVariants {
  prompt_tokens_details?: {
    cached_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    cache_write_tokens?: unknown;
  };
  prompt_cache_hit_tokens?: unknown;
  cached_tokens?: unknown;
}

const firstNumber = (candidates: readonly unknown[]): number => {
  for (const candidate of candidates) {
    if (typeof candidate === 'number') return candidate;
  }
  return 0;
};

export const openAICacheTokensFromUsage = (usage: unknown): OpenAICacheTokens => {
  if (!usage || typeof usage !== 'object') return { cacheRead: 0, cacheWrite: 0 };
  const u = usage as OpenAIUsageWithCacheVariants;
  return {
    cacheRead: firstNumber([u.prompt_tokens_details?.cached_tokens, u.prompt_cache_hit_tokens, u.cached_tokens]),
    cacheWrite: firstNumber([u.prompt_tokens_details?.cache_creation_input_tokens, u.prompt_tokens_details?.cache_write_tokens]),
  };
};

// Which convention the upstream's own `total_tokens` corroborates, or null
// when the totals cannot separate the two.
export type CachedTokenConvention = 'inclusive' | 'exclusive';

export const cachedTokenConventionFromTotals = (counts: {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}): CachedTokenConvention | null => {
  const { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite } = counts;
  const cached = cacheRead + cacheWrite;
  if (totalTokens === undefined || cached === 0) return null;
  const inclusive = inputTokens + outputTokens === totalTokens;
  const exclusive = inputTokens + cached + outputTokens === totalTokens;
  if (inclusive === exclusive) return null;
  return inclusive ? 'inclusive' : 'exclusive';
};

export interface CachedTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

// Decides whether to fold the cache buckets back into the input total.
//
// Positive evidence folds on its own. Contradictory evidence (flag enabled when
// total_tokens witnesses inclusive) or unexplained cache overflow raises a
// RangeError rather than silently over- or under-billing.
// Portkey exclusive shape reference:
// https://github.com/Portkey-AI/gateway/blob/669825cbe89ee51569918b8f78a9db486fd69dd4/src/providers/anthropic/chatComplete.ts#L612-L627
export const foldsExclusiveCacheTokens = (
  declaredExclusive: boolean,
  counts: CachedTokenCounts,
  identity: string,
): boolean => {
  const verdict = cachedTokenConventionFromTotals(counts);
  const cached = counts.cacheRead + counts.cacheWrite;
  const figures = `${identity}: input=${counts.inputTokens} cached=${cached} output=${counts.outputTokens} total=${counts.totalTokens ?? 'absent'}`;

  if (declaredExclusive && verdict === 'inclusive') {
    throw new RangeError(`usage-exclusive-cached-tokens is enabled, but total_tokens says this upstream already counts the cache buckets inside the input total; folding would over-charge input by ${cached} tokens — turn the flag off for ${figures}`);
  }
  if (declaredExclusive || verdict === 'exclusive') return true;
  if (cached > counts.inputTokens) {
    throw new RangeError(`cache counts exceed the input total and total_tokens does not say the cache buckets are reported outside it; if they are, enable usage-exclusive-cached-tokens for ${figures}`);
  }
  return false;
};

export interface UsageMeasurement {
  readonly quantities: UsageQuantities;
  readonly pricingFacts: PricingRuntimeFacts;
  readonly dumpTokenUsage: TokenUsage | null;
}

export const requestOnlyUsageMeasurement = (): UsageMeasurement => ({
  quantities: {},
  pricingFacts: {},
  dumpTokenUsage: null,
});

export const tokenUsageMeasurement = (usage: TokenUsage | null): UsageMeasurement => {
  const { tier, ...tokens } = usage ?? {};
  const inputTokens = INPUT_TOKEN_USAGE_KEYS.reduce((sum, key) => sum + (tokens[key] ?? 0), 0);
  return {
    quantities: tokenUsageQuantities(tokens),
    pricingFacts: { serviceTier: tier, inputTokens },
    dumpTokenUsage: usage,
  };
};

interface ImagesUsageShape {
  input_tokens?: unknown;
  output_tokens?: unknown;
  input_tokens_details?: unknown;
  output_tokens_details?: unknown;
}

const splitModalityCounts = (
  textUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  imageUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  total: number | undefined,
  details: unknown,
): TokenUsage | null => {
  if (total === undefined) return {};
  if (details === undefined) return { [textUsageKey]: total };
  if (!details || typeof details !== 'object') return null;
  const { text_tokens: text, image_tokens: image } = details as { text_tokens?: unknown; image_tokens?: unknown };
  if (text !== undefined && typeof text !== 'number') return null;
  if (image !== undefined && typeof image !== 'number') return null;
  if (text === undefined && image === undefined) return { [textUsageKey]: total };
  return { [textUsageKey]: text ?? 0, [imageUsageKey]: image ?? 0 };
};

export const tokenUsageFromOpenAIImagesBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const {
    input_tokens: inputTotal,
    output_tokens: outputTotal,
    input_tokens_details: inputDetails,
    output_tokens_details: outputDetails,
  } = usage as ImagesUsageShape;

  if (inputTotal !== undefined && typeof inputTotal !== 'number') return null;
  if (outputTotal !== undefined && typeof outputTotal !== 'number') return null;
  if (inputTotal === undefined && outputTotal === undefined) return null;

  const input = splitModalityCounts('input', 'input_image', inputTotal, inputDetails);
  if (input === null) return null;
  const output = splitModalityCounts('output', 'output_image', outputTotal, outputDetails);
  if (output === null) return null;

  return tokenUsage({ ...input, ...output });
};

export const tokenUsageFromBillableUsage = (billable: BillableUsage | undefined): TokenUsage | null =>
  billable === undefined ? null : tokenUsage({
    input: billable.input,
    input_cache_read: billable.cacheRead,
    input_cache_write: billable.cacheWrite,
    input_cache_write_1h: billable.cacheWrite1h,
    output: billable.output,
    ...(billable.tier !== undefined ? { tier: billable.tier } : {}),
  });

export const recordUsage = async (
  repo: UsageRepoSubset,
  keyId: string,
  modelIdentity: TelemetryModelIdentity,
  quantities: UsageQuantities,
  pricingFacts: PricingRuntimeFacts,
): Promise<void> => {
  const { selector, metrics } = priceUsageQuantities(modelIdentity.pricing, quantities, pricingFacts);
  await Promise.all([
    repo.usage.record({
      keyId,
      model: modelIdentity.model,
      upstream: modelIdentity.upstream,
      modelKey: modelIdentity.modelKey,
      hour: currentHour(),
      pricingSelector: selector,
      requests: 1,
      metrics,
    }),
    repo.apiKeys.setLastUsedAt(keyId, new Date().toISOString()),
  ]);
};

export const recordTokenUsage = async (
  repo: UsageRepoSubset,
  keyId: string,
  modelIdentity: TelemetryModelIdentity,
  usage: TokenUsage | null,
): Promise<void> => {
  const measurement = tokenUsageMeasurement(usage);
  await recordUsage(repo, keyId, modelIdentity, measurement.quantities, measurement.pricingFacts);
};
