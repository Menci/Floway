import {
  BILLING_METRICS,
  type BillingMetric,
  collectModelPricingIssues,
  type DecimalString,
  divideDecimalString,
  type ModelPricing,
  type ModelPricingIssue,
  multiplyDecimalStrings,
  parseNonNegativeDecimalString,
  PRICING_AXES,
  type PricingCoordinateValue,
  type PricingSelector,
  type PricingThresholdOperator,
} from '@floway-dev/pricing';
import type { ModelKind } from '@floway-dev/upstream-shared';
import { applyFieldPatch, type FieldPatch } from '@floway-dev/web-lib';

export type PricingDisplayUnitKey = 'mtok' | 'second' | 'kSearches';

export interface PricingField {
  readonly metric: BillingMetric;
  readonly displayUnitKey: PricingDisplayUnitKey;
  readonly displayScale: DecimalString;
}

// Rates are stored per base unit but authored per display unit; the scale bridges the two.
const tokenPricingField = (metric: BillingMetric): PricingField => ({ metric, displayUnitKey: 'mtok', displayScale: '1000000' });
const tokenPricingFields = (...metrics: BillingMetric[]): PricingField[] => metrics.map(tokenPricingField);

const pricingField = (metric: BillingMetric): PricingField => {
  if (metric === 'input_audio_seconds') return { metric, displayUnitKey: 'second', displayScale: '1' };
  if (metric === 'rerank_searches') return { metric, displayUnitKey: 'kSearches', displayScale: '1000' };
  return tokenPricingField(metric);
};

const PRICING_FIELD_BY_METRIC = Object.fromEntries(
  BILLING_METRICS.map(metric => [metric, pricingField(metric)]),
) as Record<BillingMetric, PricingField>;

export const PRICING_FIELDS_BY_KIND: Record<ModelKind, readonly PricingField[]> = {
  generation: tokenPricingFields('input_tokens', 'input_cache_read_tokens', 'input_cache_write_tokens', 'input_cache_write_1h_tokens', 'output_tokens'),
  embedding: tokenPricingFields('input_tokens'),
  transcription: [tokenPricingField('input_tokens'), tokenPricingField('input_audio_tokens'), PRICING_FIELD_BY_METRIC.input_audio_seconds, tokenPricingField('output_tokens')],
  speech: tokenPricingFields('input_tokens', 'output_tokens'),
  rerank: [tokenPricingField('input_tokens'), PRICING_FIELD_BY_METRIC.rerank_searches],
  // Decision models bill input and prompt-caching tokens; output tokens are free.
  decision: tokenPricingFields('input_tokens', 'input_cache_read_tokens', 'input_cache_write_tokens'),
};

export interface PricingThresholdDraft {
  operator: PricingThresholdOperator;
  value?: number;
}

export interface PricingEntryDraft {
  id: number;
  selector: Record<string, string | PricingThresholdDraft | undefined>;
  rates: ModelPricing['entries'][number]['rates'];
}

let draftIdSequence = 0;
export const nextPricingDraftId = (): number => ++draftIdSequence;

export const pricingEntryDraftsFor = (value: ModelPricing | undefined): PricingEntryDraft[] =>
  (value?.entries ?? []).map(entry => ({
    id: nextPricingDraftId(),
    selector: { ...(entry.selector ?? {}) },
    rates: { ...entry.rates },
  }));

const compactSelector = (draft: PricingEntryDraft): PricingSelector => {
  const selector: Record<string, PricingCoordinateValue> = {};
  for (const [axisId, coordinate] of Object.entries(draft.selector)) {
    if (typeof coordinate === 'string') selector[axisId] = coordinate;
    else if (coordinate?.value !== undefined) selector[axisId] = { operator: coordinate.operator, value: coordinate.value };
  }
  return selector;
};

// Asked of the compacted selector, not of its canonical key: a draft mid-edit can hold a
// threshold the canonicalizer rejects, and that is `collectDraftIssues`'s report to make.
export const isBaseEntry = (draft: PricingEntryDraft): boolean =>
  Object.keys(compactSelector(draft)).length === 0;

export const baseEntryOf = (drafts: readonly PricingEntryDraft[]): PricingEntryDraft | undefined =>
  drafts.find(isBaseEntry);

// An upstream may bill on a metric this kind does not declare; hiding that field would
// silently drop the rate on the next write.
export const visiblePricingFields = (
  drafts: readonly PricingEntryDraft[],
  kind: ModelKind,
  options: {
    readonly hasImageEndpoint: boolean;
    readonly supportsImageOutput: boolean;
  },
): readonly PricingField[] => {
  const fields = new Map(PRICING_FIELDS_BY_KIND[kind].map(field => [field.metric, field]));
  if (kind === 'generation') {
    if (options.hasImageEndpoint) {
      fields.set('input_image_tokens', PRICING_FIELD_BY_METRIC.input_image_tokens);
    }
    if (options.supportsImageOutput) {
      fields.set('output_image_tokens', PRICING_FIELD_BY_METRIC.output_image_tokens);
    }
  }
  for (const metric of BILLING_METRICS) {
    if (drafts.some(draft => draft.rates[metric] !== undefined)) fields.set(metric, PRICING_FIELD_BY_METRIC[metric]);
  }
  return [...fields.values()];
};

export const pricingEntryCoordinateLabel = (
  draft: PricingEntryDraft,
  formatThreshold: (operator: PricingThresholdOperator, value: number) => string,
): string | null => {
  const labels = PRICING_AXES.flatMap(axis => {
    const coordinate = draft.selector[axis.id];
    if (axis.kind === 'equality') return typeof coordinate === 'string' && coordinate !== '' ? [coordinate] : [];
    if (!coordinate || typeof coordinate !== 'object') return [];
    if (coordinate.value === undefined) return [];
    return [formatThreshold(coordinate.operator, coordinate.value)];
  });
  return labels.length > 0 ? labels.join(', ') : null;
};

export const pricingFieldLabel = (name: string, unit: string): string =>
  `${name} ($/${unit})`;

export const pricingFieldRate = (draft: PricingEntryDraft, { metric, displayScale }: PricingField): DecimalString | undefined => {
  const price = draft.rates[metric];
  return price === undefined ? undefined : multiplyDecimalStrings(price, displayScale);
};

export const collectDraftIssues = (
  drafts: readonly PricingEntryDraft[],
  pricing: ModelPricing | undefined,
): readonly ModelPricingIssue[] => {
  if (drafts.length > 0) {
    return collectModelPricingIssues({ entries: drafts.map(draft => ({ selector: compactSelector(draft), rates: draft.rates })) });
  }
  return pricing === undefined ? [] : collectModelPricingIssues(pricing);
};

export const pricingIsValid = (drafts: readonly PricingEntryDraft[], pricing: ModelPricing | undefined): boolean =>
  collectDraftIssues(drafts, pricing).length === 0;

export const pricingFromDrafts = (drafts: readonly PricingEntryDraft[]): ModelPricing | undefined => {
  if (drafts.length === 0) return undefined;
  return {
    entries: drafts.map(draft => {
      const selector = compactSelector(draft);
      return { ...(Object.keys(selector).length > 0 ? { selector } : {}), rates: { ...draft.rates } };
    }),
  };
};

export const thresholdCoordinate = (draft: PricingEntryDraft, axisId: string): PricingThresholdDraft | undefined => {
  const value = draft.selector[axisId];
  return value && typeof value === 'object' ? value : undefined;
};

export const withEqualityCoordinate = (draft: PricingEntryDraft, axisId: string, raw: string): PricingEntryDraft => {
  const value = raw.trim();
  return { ...draft, selector: { ...draft.selector, [axisId]: value || undefined } };
};

export const withThresholdCoordinate = (
  draft: PricingEntryDraft,
  axisId: string,
  patch: FieldPatch<PricingThresholdDraft>,
): PricingEntryDraft => ({
  ...draft,
  selector: { ...draft.selector, [axisId]: applyFieldPatch<PricingThresholdDraft>(thresholdCoordinate(draft, axisId) ?? { operator: 'gt' }, patch) },
});

export const withRate = (draft: PricingEntryDraft, field: PricingField, raw: string): PricingEntryDraft => {
  const displayPrice = raw.trim();
  const value = displayPrice === ''
    ? undefined
    : divideDecimalString(parseNonNegativeDecimalString(displayPrice, `pricing ${field.metric}`), field.displayScale);
  const rates = { ...draft.rates };
  if (value === undefined) delete rates[field.metric];
  else rates[field.metric] = value;
  return { ...draft, rates };
};
