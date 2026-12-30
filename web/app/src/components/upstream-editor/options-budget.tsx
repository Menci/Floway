import { BrainCircuit24Regular } from '@fluentui/react-icons';
import { type ReactNode, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  describeOptionValueError,
  UPSTREAM_OPTION_SPECS,
  type BudgetToEffortThresholds,
  type ResolvedUpstreamOptionValue,
  type UpstreamOptionScope,
} from '@floway-dev/upstream-shared';
import {
  Dropdown,
  Input,
  LISTBOX_POSITIONING,
  SettingsExpander,
  SettingsExpanderItem,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { Field, Option } from '@floway-dev/web-winui';

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;
const INHERIT_OPTION_VALUE = '__inherit__';
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const MAX_THRESHOLD = 10_000_000;

interface DraftStrings {
  readonly lowMax: string;
  readonly mediumMax: string;
  readonly highMax: string;
}

const draftsFromThresholds = (thresholds: BudgetToEffortThresholds): DraftStrings => ({
  lowMax: String(thresholds.lowMax),
  mediumMax: String(thresholds.mediumMax),
  highMax: String(thresholds.highMax),
});

const thresholdsEqual = (a: BudgetToEffortThresholds, b: BudgetToEffortThresholds): boolean =>
  a.lowMax === b.lowMax && a.mediumMax === b.mediumMax && a.highMax === b.highMax;

const parseThreshold = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!POSITIVE_INT_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_THRESHOLD ? parsed : null;
};

type ThresholdFieldKey = keyof BudgetToEffortThresholds;

const THRESHOLD_FIELD_KEYS: readonly ThresholdFieldKey[] = ['lowMax', 'mediumMax', 'highMax'];

export function BudgetToEffortExpander({
  ariaLabel,
  description,
  header,
  onChange,
  parent,
  readOnly,
  value,
}: {
  ariaLabel: string;
  description: ReactNode;
  header: ReactNode;
  onChange: (next: BudgetToEffortThresholds | undefined) => void;
  parent: ResolvedUpstreamOptionValue<BudgetToEffortThresholds> | null;
  readOnly: boolean;
  value: BudgetToEffortThresholds | undefined;
}) {
  const { t } = useTranslation();

  const isCustom = value !== undefined;
  const parentThresholds = parent?.value ?? DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS;
  const effective = value ?? parentThresholds;
  const [synced, setSynced] = useState(effective);
  const [drafts, setDrafts] = useState<DraftStrings>(() => draftsFromThresholds(effective));
  if (!thresholdsEqual(effective, synced)) {
    setSynced(effective);
    setDrafts(draftsFromThresholds(effective));
  }

  const parentSource = parent?.source as Exclude<UpstreamOptionScope, 'model'> | undefined;
  const defaultThresholdsLabel = t('upstreams.editor.options.entries.budgetToEffortThresholds.defaultThresholds');
  const customThresholdsLabel = t('upstreams.editor.options.entries.budgetToEffortThresholds.customThresholds');
  const inheritLabel = parent === null || parentSource === undefined
    ? t('upstreams.editor.options.defaultUnavailable')
    : t('upstreams.editor.options.inheritedValue', {
        value: parentSource === 'upstream' ? customThresholdsLabel : defaultThresholdsLabel,
        source: t(`upstreams.editor.options.sources.${parentSource}`),
      });

  const selected = isCustom ? 'custom' : INHERIT_OPTION_VALUE;
  const display = isCustom ? customThresholdsLabel : inheritLabel;
  const expandable = isCustom || parentSource === 'upstream';

  const parsedLow = parseThreshold(drafts.lowMax);
  const parsedMedium = parseThreshold(drafts.mediumMax);
  const parsedHigh = parseThreshold(drafts.highMax);

  const invalidInputText = t('upstreams.editor.options.invalidInput');
  const lowOrderErrorText = t('upstreams.editor.options.entries.budgetToEffortThresholds.lowOrderError');
  const mediumOrderErrorText = t('upstreams.editor.options.entries.budgetToEffortThresholds.mediumOrderError');

  const fieldErrors: Record<ThresholdFieldKey, string | null> = {
    lowMax: parsedLow === null
      ? invalidInputText
      : parsedMedium !== null && parsedLow >= parsedMedium
        ? lowOrderErrorText
        : null,
    mediumMax: parsedMedium === null
      ? invalidInputText
      : parsedHigh !== null && parsedMedium >= parsedHigh
        ? mediumOrderErrorText
        : null,
    highMax: parsedHigh === null ? invalidInputText : null,
  };

  const handleFieldChange = (field: ThresholdFieldKey, raw: string) => {
    if (readOnly || !isCustom) return;
    const nextDrafts: DraftStrings = { ...drafts, [field]: raw };
    setDrafts(nextDrafts);
    const nextLow = parseThreshold(nextDrafts.lowMax);
    const nextMedium = parseThreshold(nextDrafts.mediumMax);
    const nextHigh = parseThreshold(nextDrafts.highMax);
    if (nextLow === null || nextMedium === null || nextHigh === null) return;
    const candidate: BudgetToEffortThresholds = {
      lowMax: nextLow,
      mediumMax: nextMedium,
      highMax: nextHigh,
    };
    if (describeOptionValueError(UPSTREAM_OPTION_SPECS.budgetToEffortThresholds, candidate) !== null) return;
    setSynced(candidate);
    onChange(candidate);
  };

  return (
    <SettingsExpander
      action={
        <Dropdown
          aria-label={ariaLabel}
          listWidth="content"
          onOptionSelect={(_, data) => {
            if (data.optionValue === undefined) return;
            if (data.optionValue === INHERIT_OPTION_VALUE) {
              setSynced(parentThresholds);
              setDrafts(draftsFromThresholds(parentThresholds));
              onChange(undefined);
            } else {
              const customTarget = { ...effective };
              setSynced(customTarget);
              setDrafts(draftsFromThresholds(customTarget));
              onChange(customTarget);
            }
          }}
          positioning={DROPDOWN_POSITIONING}
          readOnly={readOnly}
          selectedOptions={[selected]}
          value={display}
        >
          <Option text={inheritLabel} value={INHERIT_OPTION_VALUE}>{inheritLabel}</Option>
          <Option text={customThresholdsLabel} value="custom">{customThresholdsLabel}</Option>
        </Dropdown>
      }
      contentFlush
      defaultOpen={isCustom}
      description={description}
      expandable={expandable}
      header={header}
      icon={<BrainCircuit24Regular />}
      revealOn={isCustom}
    >
      {THRESHOLD_FIELD_KEYS.map(key => {
        const fieldLabel = t(`upstreams.editor.options.entries.budgetToEffortThresholds.fields.${key}.label`);
        const fieldDescription = t(`upstreams.editor.options.entries.budgetToEffortThresholds.fields.${key}.description`);
        const error = isCustom ? fieldErrors[key] : null;
        return (
          <SettingsExpanderItem
            key={key}
            action={
              <Field
                validationMessage={error ?? undefined}
                validationState={error === null ? 'none' : 'error'}
              >
                <Input
                  aria-label={fieldLabel}
                  inputMode="numeric"
                  onChange={(_, data) => handleFieldChange(key, data.value)}
                  placeholder={String(parentThresholds[key])}
                  readOnly={readOnly || !isCustom}
                  value={drafts[key]}
                />
              </Field>
            }
            description={<InlineMarkdown>{fieldDescription}</InlineMarkdown>}
            header={fieldLabel}
          />
        );
      })}
    </SettingsExpander>
  );
}
