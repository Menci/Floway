import { AddRegular, DeleteRegular, WarningRegular } from '@fluentui/react-icons';
import { useId, useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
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
import { EmptyState, Dropdown, Input, PANE_GAP_CLASS, TWO_COLUMN_FORM_CLASS, OutcomeMessageBar, SectionHeader, TooltipIconButton, TruncationTooltip } from '@floway-dev/web-ui';
import {
  Button,
  Field,
  List,
  ListItem,
  Option,
  Text,
} from '@floway-dev/web-winui';

export type PricingDisplayUnitKey = 'mtok' | 'second' | 'kSearches';

export interface PricingField {
  readonly metric: BillingMetric;
  readonly displayUnitKey: PricingDisplayUnitKey;
  readonly displayScale: DecimalString;
}

const PRICING_FIELD_BY_METRIC = Object.fromEntries(
  BILLING_METRICS.map(metric => [
    metric,
    metric === 'input_audio_seconds'
      ? { metric, displayUnitKey: 'second', displayScale: '1' }
      : metric === 'rerank_searches'
        ? { metric, displayUnitKey: 'kSearches', displayScale: '1000' }
        : { metric, displayUnitKey: 'mtok', displayScale: '1000000' },
  ]),
) as Record<BillingMetric, PricingField>;

const fieldsForMetrics = (...metrics: BillingMetric[]): readonly PricingField[] =>
  metrics.map(metric => PRICING_FIELD_BY_METRIC[metric]);

export const PRICING_FIELDS_BY_KIND: Record<ModelKind, readonly PricingField[]> = {
  generation: fieldsForMetrics('input_tokens', 'input_cache_read_tokens', 'input_cache_write_tokens', 'input_cache_write_1h_tokens', 'output_tokens'),
  embedding: fieldsForMetrics('input_tokens'),
  transcription: fieldsForMetrics('input_tokens', 'input_audio_tokens', 'input_audio_seconds', 'output_tokens'),
  speech: fieldsForMetrics('input_tokens', 'output_tokens'),
  rerank: fieldsForMetrics('input_tokens', 'rerank_searches'),
  decision: fieldsForMetrics('input_tokens', 'input_cache_read_tokens', 'input_cache_write_tokens'),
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
const nextPricingDraftId = (): number => ++draftIdSequence;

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

const isBaseEntry = (draft: PricingEntryDraft): boolean => Object.keys(compactSelector(draft)).length === 0;

export const visiblePricingFields = (
  drafts: readonly PricingEntryDraft[],
  kind: ModelKind,
  options: { readonly hasImageEndpoint: boolean; readonly supportsImageOutput: boolean },
): readonly PricingField[] => {
  const fields = new Map(PRICING_FIELDS_BY_KIND[kind].map(field => [field.metric, field]));
  if (kind === 'generation') {
    if (options.hasImageEndpoint) fields.set('input_image_tokens', PRICING_FIELD_BY_METRIC.input_image_tokens);
    if (options.supportsImageOutput) fields.set('output_image_tokens', PRICING_FIELD_BY_METRIC.output_image_tokens);
  }
  for (const metric of BILLING_METRICS) {
    if (drafts.some(draft => draft.rates[metric] !== undefined)) fields.set(metric, PRICING_FIELD_BY_METRIC[metric]);
  }
  return [...fields.values()];
};

const pricingEntryCoordinateLabel = (
  draft: PricingEntryDraft,
  formatThreshold: (operator: PricingThresholdOperator, value: number) => string,
): string | null => {
  const labels = PRICING_AXES.flatMap(axis => {
    const coordinate = draft.selector[axis.id];
    if (axis.kind === 'equality') return typeof coordinate === 'string' && coordinate !== '' ? [coordinate] : [];
    if (!coordinate || typeof coordinate !== 'object' || coordinate.value === undefined) return [];
    return [formatThreshold(coordinate.operator, coordinate.value)];
  });
  return labels.length > 0 ? labels.join(', ') : null;
};

export const pricingFieldRate = (draft: PricingEntryDraft, { metric, displayScale }: PricingField): DecimalString | undefined => {
  const price = draft.rates[metric];
  return price === undefined ? undefined : multiplyDecimalStrings(price, displayScale);
};

const collectDraftIssues = (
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

export const withThresholdCoordinate = (
  draft: PricingEntryDraft,
  axisId: string,
  patch: FieldPatch<PricingThresholdDraft>,
): PricingEntryDraft => {
  const current = draft.selector[axisId];
  const base = current && typeof current === 'object' ? current : { operator: 'gt' as const };
  return { ...draft, selector: { ...draft.selector, [axisId]: applyFieldPatch<PricingThresholdDraft>(base, patch) } };
};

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

// Rates stay raw text: parsing to a number here would round sub-cent rates
// before they ever reached the protocol.
const RATE_DRAFT_PATTERN = /^\d*(?:\.\d*)?$/;

function RateInput({ label, onChange, readOnly, value }: {
  label: string;
  onChange: (raw: string) => void;
  readOnly: boolean;
  value: string | undefined;
}) {
  const [draft, setDraft] = useState(value ?? '');
  // Read while deciding what to render, so state rather than a ref.
  const [editing, setEditing] = useState(false);

  // The rate inputs are keyed by metric rather than by rule, so selecting
  // another rule hands the same input a new value instead of a new instance;
  // adopting during render rather than in an effect keeps the previous rule's
  // numbers from being painted for a frame. A focused field keeps its own
  // text: a lone `.` reaches the model as an empty rate and must not come back
  // as one.
  const [adopted, setAdopted] = useState(value);
  if (!editing && value !== adopted) {
    setAdopted(value);
    setDraft(value ?? '');
  }

  return <Field className="min-w-0" label={label}>
    <Input
      className="!w-full"
      inputMode="decimal"
      readOnly={readOnly}
      value={draft}
      onBlur={() => {
        setEditing(false);
        setDraft(value ?? '');
      }}
      onChange={(_, data) => {
        if (!RATE_DRAFT_PATTERN.test(data.value)) return;
        setDraft(data.value);
        if (data.value === '' || data.value === '.') onChange('');
        else onChange(data.value);
      }}
      onFocus={() => setEditing(true)}
    />
  </Field>;
}

const issueAffectsEntry = (issue: ModelPricingIssue, index: number): boolean => {
  if ('entryIndex' in issue) return issue.entryIndex === index;
  if ('entryIndexes' in issue) return issue.entryIndexes.includes(index);
  return true;
};

export function PricingEditor({ hasImageEndpoint, kind, onChange, readOnly, supportsImageOutput, value }: {
  hasImageEndpoint: boolean;
  kind: ModelKind;
  onChange: (value: ModelPricing | undefined) => void;
  readOnly: boolean;
  supportsImageOutput: boolean;
  value: ModelPricing | undefined;
}) {
  const { t } = useTranslation();
  const [ownDrafts, setOwnDrafts] = useState<PricingEntryDraft[]>(() => pricingEntryDraftsFor(value));
  const [selectedId, setSelectedId] = useState<number | null>(() => ownDrafts[0]?.id ?? null);
  // An editable editor owns its drafts: re-seeding from the prop mid-edit
  // would fight the operator's typing.
  const mirrored = useMemo(() => (readOnly ? pricingEntryDraftsFor(value) : null), [readOnly, value]);
  const drafts = mirrored ?? ownDrafts;
  const conditionsHeadingId = useId();
  const thresholdIdPrefix = useId();
  const ratesHeadingId = useId();

  const selectedDraftIndex = drafts.findIndex(draft => draft.id === selectedId);
  const selectedIndex = selectedDraftIndex === -1 ? 0 : selectedDraftIndex;
  const active = drafts[selectedIndex];
  const fields = useMemo(
    () => visiblePricingFields(drafts, kind, {
      hasImageEndpoint,
      supportsImageOutput,
    }),
    [drafts, hasImageEndpoint, kind, supportsImageOutput],
  );
  const issues = useMemo(() => collectDraftIssues(drafts, value), [drafts, value]);
  const baseIndex = drafts.findIndex(isBaseEntry);

  const metricName = (metric: BillingMetric): string => t(`models.editor.pricingMetrics.${metric}`);

  const commit = (next: PricingEntryDraft[]) => {
    if (readOnly) return;
    setOwnDrafts(next);
    onChange(pricingFromDrafts(next));
  };

  const patchActive = (update: (draft: PricingEntryDraft) => PricingEntryDraft) => {
    commit(drafts.map((draft, index) => (index === selectedIndex ? update(draft) : draft)));
  };

  const addEntry = () => {
    const base = drafts.find(isBaseEntry);
    const draft: PricingEntryDraft = { id: nextPricingDraftId(), selector: {}, rates: { ...(base?.rates ?? {}) } };
    setSelectedId(draft.id);
    commit([...drafts, draft]);
  };

  const removeActive = () => {
    const next = drafts.filter((_, index) => index !== selectedIndex);
    setSelectedId(next[selectedIndex]?.id ?? next[selectedIndex - 1]?.id ?? null);
    commit(next);
  };

  const issueMessage = (issue: ModelPricingIssue): string => {
    const key = 'models.editor.pricingIssue.';
    switch (issue.code) {
    case 'empty-catalog': return t(`${key}emptyCatalog`);
    case 'empty-rates': return t(`${key}emptyRates`);
    case 'invalid-rate': return t(`${key}invalidRate`, { metric: metricName(issue.metric) });
    case 'invalid-selector': return t(`${key}invalidSelector`);
    case 'base-count': return t(`${key}baseCount`);
    case 'rate-metrics': return t(`${key}rateMetrics`);
    case 'duplicate-selector': return t(`${key}duplicateSelector`);
    case 'threshold-operator-conflict': return t(`${key}thresholdConflict`);
    }
  };

  if (drafts.length === 0) {
    return <EmptyState
      action={!readOnly && <Button appearance="primary" icon={<AddRegular />} onClick={addEntry}>
        {t('models.editor.setupPricing')}
      </Button>}
      align="start"
      title={t('models.editor.noPricingEntries')}
    />;
  }

  const activeIssues = issues.filter(issue => issueAffectsEntry(issue, selectedIndex));

  return <div className={`grid min-w-0 grid-cols-[240px_minmax(0,1fr)] items-stretch ${PANE_GAP_CLASS} max-[760px]:grid-cols-1`}>
    <aside className="grid h-full min-w-0 content-start gap-2 border-0 border-r border-solid border-fui-divider pr-4 max-[760px]:border-b max-[760px]:border-r-0 max-[760px]:pb-4" aria-label={t('models.editor.pricingRules')}>
      <List
        aria-label={t('models.editor.pricingRules')}
        onSelectionChange={(_, data) => {
          const next = data.selectedItems[0];
          if (typeof next === 'number') setSelectedId(next);
        }}
        selectedItems={active ? [active.id] : []}
        selectionMode="single"
      >
        {drafts.map((draft, index) => {
          const label = pricingEntryCoordinateLabel(draft, (operator, thresholdValue) => t('models.editor.pricingThreshold', {
            operator: operator === 'gte' ? '≥' : '>',
            value: thresholdValue,
          }));
          const displayLabel = index === baseIndex
            ? t('models.editor.pricingBase')
            : label ?? t('models.editor.untitledPricingOverride');
          return <ListItem checkmark={null} key={draft.id} value={draft.id}>
            <span className="flex min-w-0 items-center gap-2">
              <TruncationTooltip content={displayLabel} relationship="label">
                {measureRef => <Text block className="winui-focus-rect" ref={measureRef} truncate size={300} weight="semibold" tabIndex={0} wrap={false}>{displayLabel}</Text>}
              </TruncationTooltip>
              {issues.some(issue => issueAffectsEntry(issue, index)) && <WarningRegular aria-label={t('models.editor.pricingErrors')} className="flex-none" fontSize={16} />}
            </span>
          </ListItem>;
        })}
      </List>
      {!readOnly && <Button appearance="subtle" className="!justify-start !px-0" icon={<AddRegular />} onClick={addEntry} size="small">
        {t('models.editor.addPricingOverride')}
      </Button>}
    </aside>

    {active && <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
      <section className="grid min-w-0 gap-3" aria-labelledby={conditionsHeadingId}>
        <SectionHeader
          description={readOnly ? undefined : t('models.editor.pricingConditionsHint')}
          level={4}
          title={t('models.editor.pricingConditions')}
          titleId={conditionsHeadingId}
          actions={!readOnly && selectedIndex !== baseIndex
            ? <TooltipIconButton danger icon={<DeleteRegular />} label={t('models.editor.removePricingEntry')} onClick={removeActive} />
            : undefined}
        />
        <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
          {PRICING_AXES.map(axis => {
            if (axis.kind === 'equality') {
              const current = active.selector[axis.id];
              return <Field className="min-w-0" key={axis.id} label={t('models.editor.serviceTierName')}>
                <Input
                  className="!w-full"
                  placeholder={t('models.editor.serviceTierPlaceholder')}
                  readOnly={readOnly}
                  value={typeof current === 'string' ? current : ''}
                  onChange={(_, data) => {
                    const trimmed = data.value.trim();
                    patchActive(draft => ({ ...draft, selector: { ...draft.selector, [axis.id]: trimmed || undefined } }));
                  }}
                />
              </Field>;
            }
            const rawCoord = active.selector[axis.id];
            const threshold = rawCoord && typeof rawCoord === 'object' ? rawCoord : undefined;
            const thresholdId = `${thresholdIdPrefix}-${axis.id}`;
            // Two field-aware controls under one Field would both take its
            // generated control id; the label names the one that carries the
            // value, and the operator select speaks for itself.
            return <Field className="min-w-0" key={axis.id} label={{ children: t('models.editor.inputTokens'), htmlFor: thresholdId }}>
              <div className="flex min-w-0 items-center gap-2">
                <Dropdown
                  aria-label={t('models.editor.operator')}
                  readOnly={readOnly}
                  className="!w-[76px] flex-none"
                  selectedOptions={[threshold?.operator ?? 'gt']}
                  value={threshold?.operator === 'gte' ? '≥' : '>'}
                  onOptionSelect={(_, data) => data.optionValue !== undefined && patchActive(draft => withThresholdCoordinate(draft, axis.id, { operator: data.optionValue as 'gt' | 'gte' }))}
                >
                  <Option value="gt">&gt;</Option>
                  <Option value="gte">≥</Option>
                </Dropdown>
                <Input
                  className="!w-full"
                  id={thresholdId}
                  inputMode="numeric"
                  readOnly={readOnly}
                  value={threshold?.value === undefined ? '' : String(threshold.value)}
                  onChange={(_, data) => {
                    const raw = data.value.trim();
                    if (raw !== '' && !/^\d+$/.test(raw)) return;
                    patchActive(draft => withThresholdCoordinate(draft, axis.id, { value: raw === '' ? undefined : Number(raw) }));
                  }}
                />
              </div>
            </Field>;
          })}
        </div>
      </section>

      <section className="grid min-w-0 gap-3" aria-labelledby={ratesHeadingId}>
        <SectionHeader
          description={readOnly ? undefined : t('models.editor.pricingRatesHint')}
          level={4}
          title={t('models.editor.pricingRates')}
          titleId={ratesHeadingId}
        />
        <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(180px,1fr))]">
          {fields.map((field: PricingField) => <RateInput
            key={field.metric}
            label={`${metricName(field.metric)} ($/${t(`models.editor.pricingUnits.${field.displayUnitKey}`)})`}
            readOnly={readOnly}
            value={pricingFieldRate(active, field)}
            onChange={raw => patchActive(draft => withRate(draft, field, raw))}
          />)}
        </div>
      </section>

      {activeIssues.length > 0 && <OutcomeMessageBar>
        {activeIssues.map((issue, index) => <Text key={`${issue.code}-${index}`}>{issueMessage(issue)}</Text>)}
      </OutcomeMessageBar>}
    </div>}
  </div>;
}
