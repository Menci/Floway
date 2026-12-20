import { useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import type { ModelLimitKey } from '../models/limits';
import { ModelLimitsFields } from '../models/limits-editor';
import { ModelModalitiesFields } from '../models/modalities-editor';
import type { AnnouncedMetadataField, AnnouncedMetadataIssues } from './validation';
import type { AnnouncedMetadata } from '@floway-dev/gateway-contracts';
import type { ModelKind } from '@floway-dev/upstream-shared';
import { applyFieldPatch, type FieldPatch } from '@floway-dev/web-lib';
import { Dropdown, Input, Switch, SECTION_STACK_CLASS, TWO_COLUMN_FORM_CLASS, SectionHeader } from '@floway-dev/web-ui';
import { Field, Option } from '@floway-dev/web-winui';

const numberValue = (value: string) => value === '' ? undefined : Number(value);
const commaSeparatedValues = (value: string) => value.split(',').map(item => item.trim()).filter(Boolean);
const sameOrderedValues = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

export function MetadataEditor({ disabled, issues, kind, onChange, readOnly, value }: {
  disabled: boolean;
  issues: AnnouncedMetadataIssues;
  kind: ModelKind;
  onChange: (value: AnnouncedMetadata) => void;
  readOnly: boolean;
  value: AnnouncedMetadata;
}) {
  const { t } = useTranslation();
  const patchLimit = (key: ModelLimitKey, raw: string) => {
    const limits = applyFieldPatch(value.limits ?? {}, { [key]: numberValue(raw) });
    onChange(applyFieldPatch(value, { limits: Object.keys(limits).length ? limits : undefined }));
  };
  const patchGeneration = (patch: FieldPatch<NonNullable<AnnouncedMetadata['generation']>>) => {
    const generation = applyFieldPatch(value.generation ?? {}, patch);
    onChange(applyFieldPatch(value, { generation: generation.image_detail_original !== undefined || generation.modalities || generation.reasoning ? generation : undefined }));
  };
  const patchReasoning = (patch: FieldPatch<NonNullable<NonNullable<AnnouncedMetadata['generation']>['reasoning']>>) => {
    const reasoning = applyFieldPatch(value.generation?.reasoning ?? {}, patch);
    const hasControl = reasoning.effort !== undefined || reasoning.budget_tokens !== undefined || reasoning.adaptive === true;
    patchGeneration({ reasoning: hasControl ? reasoning : undefined });
  };
  const effort = value.generation?.reasoning?.effort;
  const budget = value.generation?.reasoning?.budget_tokens;
  const adaptive = value.generation?.reasoning?.adaptive === true;
  const hasReasoningControl = effort !== undefined || budget !== undefined || adaptive;
  const canDisable = value.generation?.reasoning?.can_disable === true;
  const issueProps = (field: AnnouncedMetadataField) => issues[field] === undefined
    ? {}
    : { validationMessage: t(issues[field]), validationState: 'error' as const };

  return (
    <div className="grid gap-5" role="group" aria-label={t('models.aliases.metadata.heading')}>
      <section className={SECTION_STACK_CLASS}>
        <SectionHeader level={4} title={t('models.aliases.metadata.limits')} />
        <ModelLimitsFields
          columnGapClass="gap-3"
          errorFor={key => {
            const message = issues[key];
            return message === undefined ? undefined : t(message);
          }}
          kind={kind}
          limits={value.limits}
          onChange={patchLimit}
          readOnly={readOnly || disabled}
          t={t}
        />
      </section>
      {kind === 'generation' && <>
        <ModelModalitiesFields generation={value.generation} disabled={disabled} readOnly={readOnly} onChange={patchGeneration} />
        <section className={SECTION_STACK_CLASS}>
          <SectionHeader level={4} title={t('models.aliases.metadata.reasoning')} />
          <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
            <Switch checked={effort !== undefined} disabled={disabled} readOnly={readOnly} label={t('models.aliases.metadata.effortEnabled')} onChange={(_, data) => patchReasoning({ effort: data.checked ? { supported: ['low', 'medium', 'high'], default: 'medium' } : undefined })} />
            <Switch checked={budget !== undefined} disabled={disabled} readOnly={readOnly} label={t('models.aliases.metadata.budgetEnabled')} onChange={(_, data) => patchReasoning({ budget_tokens: data.checked ? {} : undefined })} />
            <Switch checked={adaptive} disabled={disabled} readOnly={readOnly} label={t('models.aliases.metadata.adaptive')} onChange={(_, data) => patchReasoning({ adaptive: data.checked ? true : undefined })} />
            <Switch checked={canDisable} disabled={disabled || !hasReasoningControl} readOnly={readOnly} label={t('models.aliases.metadata.canDisable')} onChange={(_, data) => patchReasoning({ can_disable: data.checked ? true : undefined })} />
          </div>
          {effort && <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
            <CommaSeparatedEffortsInput
              disabled={disabled}
              error={issues.efforts === undefined ? undefined : t(issues.efforts)}
              label={t('models.aliases.metadata.efforts')}
              hint={t('models.aliases.metadata.effortsHint')}
              onChange={supported => patchReasoning({ effort: { supported, default: supported.includes(effort.default) ? effort.default : supported[0] ?? '' } })}
              readOnly={readOnly}
              value={effort.supported}
            />
            <Field label={t('models.aliases.metadata.defaultEffort')}><Dropdown disabled={disabled || effort.supported.length === 0} readOnly={readOnly} selectedOptions={[effort.default]} value={effort.default} onOptionSelect={(_, data) => data.optionValue !== undefined && patchReasoning({ effort: { supported: effort.supported, default: data.optionValue } })}>{effort.supported.map(item => <Option key={item} value={item}>{item}</Option>)}</Dropdown></Field>
          </div>}
          {budget && <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
            <Field label={t('models.aliases.metadata.minBudget')} {...issueProps('budgetMin')}><Input disabled={disabled} min={0} readOnly={readOnly} type="number" value={budget.min?.toString() ?? ''} onChange={(_, data) => patchReasoning({ budget_tokens: applyFieldPatch(budget, { min: numberValue(data.value) }) })} /></Field>
            <Field label={t('models.aliases.metadata.maxBudget')} {...issueProps('budgetMax')}><Input disabled={disabled} min={0} readOnly={readOnly} type="number" value={budget.max?.toString() ?? ''} onChange={(_, data) => patchReasoning({ budget_tokens: applyFieldPatch(budget, { max: numberValue(data.value) }) })} /></Field>
          </div>}
        </section>
      </>}
    </div>
  );
}

function CommaSeparatedEffortsInput({ disabled, error, hint, label, onChange, readOnly, value }: {
  disabled: boolean;
  error?: string | undefined;
  hint: string;
  label: string;
  onChange: (value: string[]) => void;
  readOnly: boolean;
  value: readonly string[];
}) {
  const [draft, setDraft] = useState(() => ({ projected: [...value], text: value.join(', ') }));
  const currentDraft = sameOrderedValues(draft.projected, value)
    ? draft
    : { projected: [...value], text: value.join(', ') };
  if (currentDraft !== draft) setDraft(currentDraft);

  return <Field hint={hint} label={label} {...(error === undefined ? {} : { validationMessage: error, validationState: 'error' as const })}>
    <Input
      disabled={disabled}
      readOnly={readOnly}
      value={currentDraft.text}
      onBlur={() => setDraft({ projected: [...value], text: value.join(', ') })}
      onChange={(_, data) => {
        const projected = commaSeparatedValues(data.value);
        setDraft({ projected, text: data.value });
        onChange(projected);
      }}
    />
  </Field>;
}
