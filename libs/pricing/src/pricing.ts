import { divideDecimalString, parseNonNegativeDecimalString, type DecimalString } from './decimal.ts';

// Response-side `default` (OpenAI), `standard` (Anthropic), and blank values
// identify base service. Other open-string values remain byte-preserving.
// https://developers.openai.com/api/docs/guides/priority-processing
// https://docs.claude.com/en/api/service-tiers
// https://docs.claude.com/en/build-with-claude/fast-mode
export const billableServiceTier = (tier: string | null | undefined): string | null => {
  if (tier == null) return null;
  const normalized = tier.trim().toLowerCase();
  return normalized === '' || normalized === 'default' || normalized === 'standard' ? null : tier;
};

// Disjoint billing metrics a single request can be charged on. Every count
// keyed by these is non-overlapping: a prompt token is counted under exactly
// one input metric, never several at once.
//
// Bare `input`/`output` preserve an upstream's general counters; they are not
// assumed to be text-only when the upstream does not report modalities
// separately. The `_image` variants are used only for separately metered image
// counters, and adapters keep them disjoint from the corresponding general
// counter. Every metric is priced explicitly; an absent rate leaves that
// metric unpriced. Image cache metrics are absent until an upstream
// exposes disjoint counters that can be recorded without inference.
//
// `input_cache_write` is the generic cache-write bucket — protocols without
// a TTL distinction land all their writes here, and on Anthropic it covers
// the default (5-minute) TTL bucket. `input_cache_write_1h` is the explicit
// 1-hour bucket Anthropic surfaces under
// `cache_creation.ephemeral_1h_input_tokens` (extended-cache-ttl-2025-04-11).
// They are disjoint subsets of `cache_creation_input_tokens`.
export const BILLING_METRICS = ['input_tokens', 'input_cache_read_tokens', 'input_cache_write_tokens', 'input_cache_write_1h_tokens', 'input_image_tokens', 'input_audio_tokens', 'input_audio_seconds', 'output_tokens', 'output_image_tokens', 'rerank_searches'] as const;
export type BillingMetric = (typeof BILLING_METRICS)[number];

export const parseBillingMetric = (value: unknown, label = 'billing metric'): BillingMetric => {
  if (typeof value === 'string' && (BILLING_METRICS as readonly string[]).includes(value)) return value as BillingMetric;
  throw new TypeError(`${label} is invalid: ${JSON.stringify(value)}`);
};

/**
 * USD per one base metric unit (for example, per single token) for one pricing
 * entry. Every value must be a canonical non-negative plain base-10 decimal
 * string (use {@link perMillionTokenRates} or {@link tokenBasePricing} when
 * starting from published per-million-token rates).
 */
export type PriceVector = Partial<Record<BillingMetric, DecimalString>>;

export type PricingThresholdOperator = 'gt' | 'gte';

export interface PricingThresholdCoordinate {
  operator: PricingThresholdOperator;
  value: number;
}

export type PricingCoordinateValue = string | PricingThresholdCoordinate;
export type PricingSelector = Readonly<Record<string, PricingCoordinateValue>>;

export type PricingContext = Readonly<{
  serviceTier?: string | null | undefined;
  inputTokens?: number | undefined;
}>;

type PricingContextKey<Value> = {
  [Key in keyof PricingContext]-?: Exclude<PricingContext[Key], null | undefined> extends Value ? Key : never;
}[keyof PricingContext] & string;

type PricingAxis =
  | { id: string; kind: 'equality'; label: string; contextKey: PricingContextKey<string> }
  | { id: string; kind: 'threshold'; label: string; contextKey: PricingContextKey<number> };

// Each axis binds its authoring metadata to the `PricingContext` field used for
// request projection, so a new registry entry cannot silently remain runtime-inert.
export const PRICING_AXES = [
  { id: 'serviceTier', kind: 'equality', label: 'Service Tier', contextKey: 'serviceTier' },
  { id: 'inputTokens', kind: 'threshold', label: 'Input Tokens', contextKey: 'inputTokens' },
] as const satisfies readonly PricingAxis[];

interface PricingEntry {
  selector?: PricingSelector;
  rates: PriceVector;
}

/**
 * Per-model pricing as symmetric flat entries. Exactly one entry omits
 * `selector` (`{ rates }`) as the Base vector; additional entries specify
 * non-default selector coordinates with the exact same metric keys as Base. An
 * exact selector miss resolves to the whole Base vector without merging fields.
 */
export interface ModelPricing {
  entries: readonly PricingEntry[];
}

interface PricedRequest {
  selector: PricingSelector;
  rates: PriceVector | null;
}

export type ModelPricingIssue =
  | { code: 'empty-catalog'; error: Error }
  | { code: 'empty-rates'; entryIndex: number; error: Error }
  | { code: 'invalid-rate'; entryIndex: number; metric: BillingMetric; error: Error }
  | { code: 'invalid-selector'; entryIndex: number; error: Error }
  | { code: 'base-count'; entryIndexes: readonly number[]; error: Error }
  | {
    code: 'rate-metrics';
    entryIndex: number;
    baseIndex: number;
    missingMetrics: readonly BillingMetric[];
    addedMetrics: readonly BillingMetric[];
    error: Error;
  }
  | { code: 'duplicate-selector'; selector: PricingSelector; selectorKey: string; entryIndexes: readonly number[]; error: Error }
  | {
    code: 'threshold-operator-conflict';
    axisId: string;
    value: number;
    entryIndexes: readonly [number, number];
    error: Error;
  };

const validatePriceVector = (pricing: PriceVector, path = 'price vector'): void => {
  const metrics = BILLING_METRICS.filter(metric => pricing[metric] !== undefined);
  if (metrics.length === 0) throw new Error(`${path} must contain at least one rate`);
  for (const metric of metrics) {
    const rate = pricing[metric]!;
    const canonical = parseNonNegativeDecimalString(rate, `${path}.${metric}`);
    if (canonical !== rate) throw new Error(`${path}.${metric} must be canonical: ${JSON.stringify(canonical)}`);
  }
};

const axisById = new Map<string, PricingAxis>(PRICING_AXES.map(axis => [axis.id, axis]));

const canonicalThreshold = (value: PricingCoordinateValue, path: string): PricingThresholdCoordinate => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path} must be a threshold object`);
  const unknownKeys = Object.keys(value).filter(key => key !== 'operator' && key !== 'value');
  if (unknownKeys.length > 0) throw new RangeError(`${path} has unknown fields: ${unknownKeys.join(', ')}`);
  const { operator, value: threshold } = value;
  if (operator !== 'gt' && operator !== 'gte') throw new RangeError(`${path}.operator must be "gt" or "gte"`);
  if (!Number.isSafeInteger(threshold) || threshold <= 0) throw new RangeError(`${path}.value must be a positive safe integer`);
  return { operator, value: threshold };
};

export const canonicalizePricingSelector = (selector: PricingSelector | undefined): PricingSelector => {
  const canonical: Record<string, PricingCoordinateValue> = {};
  for (const axisId of Object.keys(selector ?? {}).toSorted()) {
    const axis = axisById.get(axisId);
    if (!axis) throw new RangeError(`unknown pricing selector axis: ${axisId}`);
    const value = selector![axisId];
    if (axis.kind === 'equality') {
      if (typeof value !== 'string' || value.length === 0) throw new RangeError(`pricing selector ${axisId} must be a non-empty string`);
      canonical[axisId] = value;
    } else {
      canonical[axisId] = canonicalThreshold(value, `pricing selector ${axisId}`);
    }
  }
  return canonical;
};

export const canonicalPricingSelectorKey = (selector: PricingSelector | undefined): string =>
  JSON.stringify(canonicalizePricingSelector(selector));

export const parsePricingSelectorKey = (key: string): PricingSelector => {
  const parsed: unknown = JSON.parse(key);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('pricing selector key must encode an object');
  const selector = canonicalizePricingSelector(parsed as PricingSelector);
  if (JSON.stringify(selector) !== key) throw new Error('pricing selector key is not canonical');
  return selector;
};

const selectorCoordinatesByKind = (selector: PricingSelector, kind: PricingAxis['kind']): PricingSelector =>
  Object.fromEntries(Object.entries(selector).filter(([axisId]) => axisById.get(axisId)!.kind === kind));

const equalityScopeKey = (selector: PricingSelector): string =>
  JSON.stringify(selectorCoordinatesByKind(selector, 'equality'));

const pricingMetrics = (rates: PriceVector): readonly BillingMetric[] =>
  BILLING_METRICS.filter(metric => rates[metric] !== undefined);

export const collectModelPricingIssues = (pricing: ModelPricing): readonly ModelPricingIssue[] => {
  const issues: ModelPricingIssue[] = [];
  if (pricing.entries.length === 0) {
    issues.push({ code: 'empty-catalog', error: new Error('model pricing must declare at least one entry') });
    return issues;
  }

  const selectors: (PricingSelector | undefined)[] = [];
  for (let entryIndex = 0; entryIndex < pricing.entries.length; entryIndex++) {
    const entry = pricing.entries[entryIndex]!;
    const metrics = pricingMetrics(entry.rates);
    if (metrics.length === 0) {
      issues.push({
        code: 'empty-rates',
        entryIndex,
        error: new Error(`model pricing entry ${entryIndex}.rates must contain at least one rate`),
      });
    }
    for (const metric of metrics) {
      const rate = entry.rates[metric]!;
      try {
        const canonical = parseNonNegativeDecimalString(rate, `model pricing entry ${entryIndex}.rates.${metric}`);
        if (canonical !== rate) throw new Error(`model pricing entry ${entryIndex}.rates.${metric} must be canonical: ${JSON.stringify(canonical)}`);
      } catch (cause) {
        issues.push({
          code: 'invalid-rate',
          entryIndex,
          metric,
          error: cause instanceof Error ? cause : new Error(String(cause)),
        });
      }
    }
    try {
      const selector = canonicalizePricingSelector(entry.selector);
      if (typeof selector.serviceTier === 'string' && billableServiceTier(selector.serviceTier) === null) {
        throw new RangeError('pricing selector serviceTier must not denote Base; omit the coordinate instead');
      }
      selectors[entryIndex] = selector;
    } catch (cause) {
      issues.push({
        code: 'invalid-selector',
        entryIndex,
        error: cause instanceof Error ? cause : new Error(String(cause)),
      });
    }
  }

  const baseIndexes = selectors.flatMap((selector, index) =>
    selector !== undefined && Object.keys(selector).length === 0 ? [index] : []);
  if (baseIndexes.length !== 1) {
    issues.push({
      code: 'base-count',
      entryIndexes: baseIndexes,
      error: new Error('model pricing must declare exactly one base entry'),
    });
  }

  if (baseIndexes.length === 1) {
    const baseIndex = baseIndexes[0]!;
    const expectedMetrics = pricingMetrics(pricing.entries[baseIndex]!.rates);
    const expectedSet = new Set(expectedMetrics);
    for (let entryIndex = 0; entryIndex < pricing.entries.length; entryIndex++) {
      if (entryIndex === baseIndex) continue;
      const metrics = pricingMetrics(pricing.entries[entryIndex]!.rates);
      const metricSet = new Set(metrics);
      const missingMetrics = expectedMetrics.filter(metric => !metricSet.has(metric));
      const addedMetrics = metrics.filter(metric => !expectedSet.has(metric));
      if (missingMetrics.length > 0 || addedMetrics.length > 0) {
        issues.push({
          code: 'rate-metrics',
          entryIndex,
          baseIndex,
          missingMetrics,
          addedMetrics,
          error: new Error(`model pricing entry ${entryIndex}.rates must define the same metrics as the base entry (${expectedMetrics.join(', ')})`),
        });
      }
    }
  }

  const selectorIndexesByKey = new Map<string, number[]>();
  for (let entryIndex = 0; entryIndex < selectors.length; entryIndex++) {
    const selector = selectors[entryIndex];
    if (selector === undefined) continue;
    const key = JSON.stringify(selector);
    const indexes = selectorIndexesByKey.get(key) ?? [];
    indexes.push(entryIndex);
    selectorIndexesByKey.set(key, indexes);
  }
  for (const [selectorKey, entryIndexes] of selectorIndexesByKey) {
    if (entryIndexes.length < 2) continue;
    issues.push({
      code: 'duplicate-selector',
      selector: selectors[entryIndexes[0]!]!,
      selectorKey,
      entryIndexes,
      error: new Error(`duplicate pricing entry selector: ${selectorKey}`),
    });
  }

  const selectorKeys = new Set<string>();
  const thresholdOperatorsByScope = new Map<string, Map<string, Map<number, { operator: PricingThresholdOperator; entryIndex: number }>>>();
  const operatorsFor = (scopeKey: string, axisId: string): Map<number, { operator: PricingThresholdOperator; entryIndex: number }> => {
    const byAxis = thresholdOperatorsByScope.get(scopeKey) ?? new Map<string, Map<number, { operator: PricingThresholdOperator; entryIndex: number }>>();
    thresholdOperatorsByScope.set(scopeKey, byAxis);
    const operators = byAxis.get(axisId) ?? new Map<number, { operator: PricingThresholdOperator; entryIndex: number }>();
    byAxis.set(axisId, operators);
    return operators;
  };
  for (let entryIndex = 0; entryIndex < selectors.length; entryIndex++) {
    const selector = selectors[entryIndex];
    if (selector === undefined) continue;
    const key = JSON.stringify(selector);
    if (selectorKeys.has(key)) continue;
    selectorKeys.add(key);
    const scopeKey = equalityScopeKey(selector);
    for (const [axisId, coordinate] of Object.entries(selector)) {
      if (typeof coordinate === 'string') continue;
      const overlappingScopes = scopeKey === '{}'
        ? [...thresholdOperatorsByScope.keys()]
        : ['{}', scopeKey];
      for (const overlappingScope of overlappingScopes) {
        const existing = thresholdOperatorsByScope.get(overlappingScope)?.get(axisId)?.get(coordinate.value);
        if (existing !== undefined && existing.operator !== coordinate.operator) {
          issues.push({
            code: 'threshold-operator-conflict',
            axisId,
            value: coordinate.value,
            entryIndexes: [existing.entryIndex, entryIndex],
            error: new Error(`conflicting pricing threshold operators for ${axisId} at ${coordinate.value} in overlapping equality scopes`),
          });
        }
      }
      operatorsFor(scopeKey, axisId).set(coordinate.value, { operator: coordinate.operator, entryIndex });
    }
  }
  return issues;
};

export const validateModelPricing = (pricing: ModelPricing): void => {
  const issue = collectModelPricingIssues(pricing)[0];
  if (issue) throw issue.error;
};

interface CompiledModelPricing {
  ratesBySelectorKey: ReadonlyMap<string, PriceVector>;
  thresholdBandsByAxisAndEqualityScope: ReadonlyMap<string, ReadonlyMap<string, readonly PricingThresholdCoordinate[]>>;
}

const compiledPricing = new WeakMap<ModelPricing, CompiledModelPricing>();

// Pricing objects are immutable after provider/config construction. Compilation
// validates and canonicalizes once per stable object identity.
const compileModelPricing = (pricing: ModelPricing): CompiledModelPricing => {
  const existing = compiledPricing.get(pricing);
  if (existing) return existing;
  validateModelPricing(pricing);
  const ratesBySelectorKey = new Map<string, PriceVector>();
  const bandsByAxisAndEqualityScope = new Map<string, Map<string, Map<number, PricingThresholdCoordinate>>>();
  for (const entry of pricing.entries) {
    const selector = canonicalizePricingSelector(entry.selector);
    ratesBySelectorKey.set(JSON.stringify(selector), entry.rates);
    for (const axis of PRICING_AXES) {
      if (axis.kind !== 'threshold') continue;
      const coordinate = selector[axis.id];
      if (typeof coordinate !== 'object') continue;
      const scopeKey = equalityScopeKey(selector);
      const bandsByScope = bandsByAxisAndEqualityScope.get(axis.id) ?? new Map<string, Map<number, PricingThresholdCoordinate>>();
      bandsByAxisAndEqualityScope.set(axis.id, bandsByScope);
      const bands = bandsByScope.get(scopeKey) ?? new Map<number, PricingThresholdCoordinate>();
      bands.set(coordinate.value, coordinate);
      bandsByScope.set(scopeKey, bands);
    }
  }
  const thresholdBandsByAxisAndEqualityScope = new Map(
    [...bandsByAxisAndEqualityScope].map(([axisId, bandsByScope]) => [
      axisId,
      new Map([...bandsByScope].map(([scopeKey, bands]) =>
        [scopeKey, [...bands.values()].toSorted((a, b) => b.value - a.value)] as const)),
    ] as const),
  );
  const compiled = { ratesBySelectorKey, thresholdBandsByAxisAndEqualityScope };
  compiledPricing.set(pricing, compiled);
  return compiled;
};

const pricingEntry = (rates: PriceVector, selector?: PricingSelector): PricingEntry => {
  validatePriceVector(rates);
  const canonicalSelector = canonicalizePricingSelector(selector);
  return { ...(Object.keys(canonicalSelector).length > 0 ? { selector: canonicalSelector } : {}), rates };
};

/**
 * Builds and validates a {@link ModelPricing} table from one or more pricing
 * entries (requiring exactly one Base entry without a selector and matching
 * metric sets across all entries).
 */
export const modelPricing = (...entries: PricingEntry[]): ModelPricing => {
  const pricing: ModelPricing = { entries };
  compileModelPricing(pricing);
  return pricing;
};

/**
 * Scales USD-per-1,000,000-token decimal strings into per-token rates via
 * decimal division only (no pricing validation; wrap in a `{ rates }` entry for
 * {@link modelPricing} or an enclosing {@link ModelPricing} for
 * {@link validateModelPricing}).
 */
export const perMillionTokenRates = (publishedRates: PriceVector): PriceVector => Object.fromEntries(
  Object.entries(publishedRates).map(([metric, price]) => [metric, divideDecimalString(price, '1000000')]),
) as PriceVector;

/**
 * Creates a pricing entry for {@link modelPricing} from published
 * USD-per-1,000,000-token rates (validates rates and selector syntax; Base-tier
 * and cross-entry checks run in {@link modelPricing}). Scales rates to
 * per-token internally; do not pre-scale `publishedRates` with
 * {@link perMillionTokenRates}.
 */
export const tokenPricingEntry = (publishedRates: PriceVector, selector?: PricingSelector): PricingEntry =>
  pricingEntry(perMillionTokenRates(publishedRates), selector);

/**
 * Creates a Base-only {@link ModelPricing} from published USD-per-1,000,000-token
 * rates (for example `{ input_tokens: '2.5', output_tokens: '10' }`). Scales
 * rates to per-token internally; do not pre-scale `publishedRates` with
 * {@link perMillionTokenRates}.
 */
export const tokenBasePricing = (publishedRates: PriceVector): ModelPricing =>
  modelPricing(pricingEntry(perMillionTokenRates(publishedRates)));

const thresholdMatches = (coordinate: PricingThresholdCoordinate, value: number): boolean =>
  coordinate.operator === 'gt' ? value > coordinate.value : value >= coordinate.value;

export const priceRequest = (pricing: ModelPricing | null, context: PricingContext): PricedRequest => {
  const compiled = pricing ? compileModelPricing(pricing) : undefined;
  const selector: Record<string, PricingCoordinateValue> = {};
  for (const axis of PRICING_AXES) {
    if (axis.kind !== 'equality') continue;
    const value = context[axis.contextKey];
    if (value != null) selector[axis.id] = value;
  }
  const scopeKey = equalityScopeKey(canonicalizePricingSelector(selector));
  for (const axis of PRICING_AXES) {
    if (axis.kind !== 'threshold') continue;
    const value = context[axis.contextKey];
    if (value === undefined) continue;
    const bandsByScope = compiled?.thresholdBandsByAxisAndEqualityScope.get(axis.id);
    const bands = [
      ...(bandsByScope?.get('{}') ?? []),
      ...(scopeKey === '{}' ? [] : (bandsByScope?.get(scopeKey) ?? [])),
    ].toSorted((a, b) => b.value - a.value);
    const band = bands.find(coordinate => thresholdMatches(coordinate, value));
    if (band) selector[axis.id] = band;
  }
  const canonicalSelector = canonicalizePricingSelector(selector);
  const exactRates = compiled?.ratesBySelectorKey.get(JSON.stringify(canonicalSelector));
  if (exactRates !== undefined) return { selector: canonicalSelector, rates: exactRates };
  const baseRates = compiled?.ratesBySelectorKey.get('{}');
  return baseRates !== undefined
    ? { selector: {}, rates: baseRates }
    : { selector: canonicalSelector, rates: null };
};
