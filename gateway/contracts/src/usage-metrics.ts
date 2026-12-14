import type { MonitoringOverviewScope, MonitoringOverviewSnapshot, MonitoringKeyMetadata, MonitoringUserMetadata } from './monitoring-overview-types.ts';
import type { WebSearchBackendName } from './web-search.ts';
import {
  addDecimalStrings,
  BILLING_METRICS,
  decimalStringToNumber,
  parseDecimalString,
  parseNonNegativeDecimalString,
  type BillingMetric,
  type DecimalString,
  type PriceVector,
  type PricingSelector,
} from '@floway-dev/pricing';

export const usageUpstreamDimensionPrefix = 'upstream:';
export const usageWithoutUpstreamDimensionValue = 'none';

export const tokenUsageUnattributedUserId = 0;

export const usageUpstreamDimensionValue = (upstream: string | null): string =>
  upstream === null ? usageWithoutUpstreamDimensionValue : `${usageUpstreamDimensionPrefix}${upstream}`;

export const usageUpstreamFromDimensionValue = (value: string): string | null => {
  if (value === usageWithoutUpstreamDimensionValue) return null;
  if (!value.startsWith(usageUpstreamDimensionPrefix)) throw new TypeError(`Invalid Usage upstream dimension value: ${value}`);
  return value.slice(usageUpstreamDimensionPrefix.length);
};

export interface UsageMetricRecord {
  metric: BillingMetric;
  quantity: DecimalString;
  unitPrice: DecimalString | null;
}

export type UsageQuantities = Partial<Record<BillingMetric, DecimalString>>;

// Disjoint protocol-level token counts. Absent keys mean zero for that
// token category. No key's count overlaps another's. `tier` is only the normalized
// upstream observation used in `PricingContext`; it is projected into the
// generic `pricingSelector` at recording time and is not persisted directly.
export interface TokenUsage {
  input?: number;
  input_cache_read?: number;
  input_cache_write?: number;
  input_cache_write_1h?: number;
  input_image?: number;
  output?: number;
  output_image?: number;
  tier?: string | null;
}

export interface UsageRecord {
  keyId: string;
  model: string;
  upstream: string | null;
  hour: string;
  // Canonical, self-describing selector coordinate for this bucket. The SQL
  // identity stores its sorted-key JSON form; repository reads expose the typed
  // object. `{}` is the base coordinate.
  pricingSelector: PricingSelector;
  requests: number;
  metrics: UsageMetricRecord[];
}

export type UsageOverviewGroupBy = 'keyId' | 'userId' | 'model' | 'upstream';
export type UsageOverviewAxis = UsageOverviewGroupBy | 'none';

export interface UsageOverviewRecord {
  group: string;
  requests: number;
  metrics: Array<{ metric: BillingMetric; quantity: DecimalString }>;
  cost: DecimalString | null;
}

export interface UsageOverviewFilters {
  keyIds: readonly string[];
  userIds: readonly number[];
  models: readonly string[];
  upstreams: readonly string[];
}

export interface UsageOverviewResult {
  firstHour: string;
  lastHour: string;
  axes: Record<UsageOverviewAxis, UsageOverviewRecord[]>;
  dimensionValues: {
    keyIds: string[];
    userIds: number[];
    models: string[];
    upstreams: string[];
  };
}

export type WebSearchUsageAction = 'search' | 'fetch_page';

export interface WebSearchUsageRecord {
  backend: WebSearchBackendName;
  keyId: string;
  action: WebSearchUsageAction;
  hour: string;
  requests: number;
}

export interface DisplayUsageMetric {
  metric: BillingMetric;
  quantity: DecimalString;
}

export interface DisplayUsageRecord {
  keyId: string;
  model: string;
  hour: string;
  requests: number;
  metrics: DisplayUsageMetric[];
  cost: DecimalString | null;
}

export interface DisplayUsageByUserRecord {
  userId: number;
  model: string;
  hour: string;
  requests: number;
  metrics: DisplayUsageMetric[];
  cost: DecimalString | null;
}

export interface DisplayWebSearchUsageByKeyRecord {
  backend: WebSearchBackendName;
  keyId: string;
  hour: string;
  requests: number;
}

export interface DisplayWebSearchUsageByUserRecord {
  backend: WebSearchBackendName;
  userId: number;
  hour: string;
  requests: number;
}

export type UsageKeyMetadata = MonitoringKeyMetadata;
export type UsageUserMetadata = MonitoringUserMetadata;
export type TokenUsageOverviewScope = MonitoringOverviewScope;

export interface TokenUsageByKeyResponse {
  view: 'self-by-key';
  records: Array<DisplayUsageRecord & {
    keyName: string;
    keyCreatedAt: string;
  }>;
  keys: UsageKeyMetadata[];
}

export interface TokenUsageByUserResponse {
  view: 'all-by-user';
  records: DisplayUsageByUserRecord[];
  users: UsageUserMetadata[];
}

export interface TokenUsageOverviewBucket extends Omit<UsageOverviewResult, 'firstHour' | 'lastHour'> {
  bucket: string;
  start: string;
  end: string;
}

export type TokenUsageOverviewResponse = MonitoringOverviewSnapshot<TokenUsageOverviewBucket>;

export interface SearchUsageByKeyResponse {
  view: 'self-by-key';
  records: Array<DisplayWebSearchUsageByKeyRecord & {
    keyName: string;
    keyCreatedAt: string;
  }>;
  keys: UsageKeyMetadata[];
}

export interface SearchUsageByUserResponse {
  view: 'all-by-user';
  records: DisplayWebSearchUsageByUserRecord[];
  users: UsageUserMetadata[];
}

const INPUT_TOKEN_METRICS = [
  'input_tokens',
  'input_cache_read_tokens',
  'input_cache_write_tokens',
  'input_cache_write_1h_tokens',
  'input_image_tokens',
  'input_audio_tokens',
] as const satisfies readonly BillingMetric[];

const TOKEN_METRIC_BY_USAGE_KEY = {
  input: 'input_tokens',
  input_cache_read: 'input_cache_read_tokens',
  input_cache_write: 'input_cache_write_tokens',
  input_cache_write_1h: 'input_cache_write_1h_tokens',
  input_image: 'input_image_tokens',
  output: 'output_tokens',
  output_image: 'output_image_tokens',
} as const satisfies Record<Exclude<keyof TokenUsage, 'tier'>, BillingMetric>;

export const usageMetricRows = (record: UsageRecord): UsageMetricRecord[] => {
  const seen = new Set<BillingMetric>();
  for (const row of record.metrics) {
    if (seen.has(row.metric)) throw new Error(`Duplicate usage metric: ${row.metric}`);
    seen.add(row.metric);
    const quantity = parseNonNegativeDecimalString(row.quantity, `usage metric ${row.metric} quantity`);
    if (quantity !== row.quantity) throw new TypeError(`usage metric ${row.metric} quantity must be canonical: ${JSON.stringify(row.quantity)}`);
    if (row.unitPrice !== null) {
      const unitPrice = parseNonNegativeDecimalString(row.unitPrice, `usage metric ${row.metric} unit price`);
      if (unitPrice !== row.unitPrice) throw new TypeError(`usage metric ${row.metric} unit price must be canonical: ${JSON.stringify(row.unitPrice)}`);
    }
  }
  return record.metrics;
};

export const usageMetrics = (quantities: UsageQuantities, rates: PriceVector | null): UsageMetricRecord[] =>
  BILLING_METRICS.flatMap(metric => {
    const quantity = quantities[metric];
    if (quantity === undefined) return [];
    return [{ metric, quantity, unitPrice: rates?.[metric] ?? null }];
  });

export const tokenUsageQuantities = (tokens: TokenUsage): UsageQuantities => {
  const quantities: UsageQuantities = {};
  for (const [key, metric] of Object.entries(TOKEN_METRIC_BY_USAGE_KEY) as [keyof typeof TOKEN_METRIC_BY_USAGE_KEY, BillingMetric][]) {
    const quantity = tokens[key];
    if (quantity !== undefined) quantities[metric] = parseDecimalString(String(quantity), `token usage ${key}`);
  }
  return quantities;
};

export const sumInputTokenQuantities = (quantities: UsageQuantities): number | null => {
  let sawAny = false;
  let total = 0;
  for (const metric of INPUT_TOKEN_METRICS) {
    const raw = quantities[metric];
    if (raw === undefined) continue;
    sawAny = true;
    total += decimalStringToNumber(raw);
  }
  return sawAny ? total : null;
};

export const outputTokenQuantity = (quantities: UsageQuantities): number | null =>
  quantities.output_tokens === undefined ? null : decimalStringToNumber(quantities.output_tokens);

export const mergeUsageQuantities = (entries: readonly UsageQuantities[]): UsageQuantities => {
  const totals: UsageQuantities = {};
  for (const quantities of entries) {
    for (const metric of BILLING_METRICS) {
      const value = quantities[metric];
      if (value === undefined) continue;
      const existing = totals[metric];
      totals[metric] = existing === undefined ? value : addDecimalStrings(existing, value);
    }
  }
  return totals;
};
