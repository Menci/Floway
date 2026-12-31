import { type ReactNode, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  UPSTREAM_OPTION_SPECS,
  type BudgetToEffortThresholds,
  type ResolvedUpstreamOptionValue,
} from '@floway-dev/upstream-shared';
import {
  Input,
  SettingsExpander,
  SettingsExpanderItem,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { Field } from '@floway-dev/web-winui';

const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const { min: MIN_THRESHOLD, max: MAX_THRESHOLD } = UPSTREAM_OPTION_SPECS.budgetToEffortThresholds;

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
  return parsed >= MIN_THRESHOLD && parsed <= MAX_THRESHOLD ? parsed : null;
};

type ThresholdFieldKey = keyof BudgetToEffortThresholds;

const THRESHOLD_FIELD_KEYS: readonly ThresholdFieldKey[] = ['lowMax', 'mediumMax', 'highMax'];

export function BudgetToEffortExpander({
  action,
  description,
  header,
  icon,
  onChange,
  parent,
  readOnly,
  value,
}: {
  action: ReactNode;
  description: ReactNode;
  header: ReactNode;
  icon: ReactNode;
  onChange: (next: BudgetToEffortThresholds) => void;
  parent: ResolvedUpstreamOptionValue<BudgetToEffortThresholds> | null;
  readOnly: boolean;
  value: BudgetToEffortThresholds | undefined;
}) {
  const { t } = useTranslation();

  const isCustom = value !== undefined;
  const parentThresholds = parent?.value ?? DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS;
  const effective = value ?? parentThresholds;
  const [syncedCustom, setSyncedCustom] = useState(isCustom);
  const [synced, setSynced] = useState(effective);
  const [drafts, setDrafts] = useState<DraftStrings>(() => draftsFromThresholds(effective));
  if (isCustom !== syncedCustom || !thresholdsEqual(effective, synced)) {
    setSyncedCustom(isCustom);
    setSynced(effective);
    setDrafts(draftsFromThresholds(effective));
  }

  const expandable = isCustom || parent?.source === 'upstream';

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
    if (nextLow >= nextMedium || nextMedium >= nextHigh) return;
    const candidate: BudgetToEffortThresholds = {
      lowMax: nextLow,
      mediumMax: nextMedium,
      highMax: nextHigh,
    };
    setSynced(candidate);
    onChange(candidate);
  };

  return (
    <SettingsExpander
      action={action}
      contentFlush
      defaultOpen={isCustom}
      description={description}
      expandable={expandable}
      header={header}
      icon={icon}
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
