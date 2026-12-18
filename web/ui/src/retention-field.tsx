import { useId } from 'react';
import type { ReactNode } from 'react';

import { useDangerTextClass } from './danger';
import { RetentionCombobox, type RetentionComboboxValue, type RetentionPreset } from './retention-combobox';
import type { DurationUnit } from './retention-mask';
import type { RetentionValue } from './retention-value';
import { SettingsCard } from './settings-card';
import { useTranslation } from './translation';
import { Text } from '@floway-dev/web-winui';

export type { RetentionValue };

const comboboxValueFor = (value: RetentionValue, offValue: 0 | null): RetentionComboboxValue => {
  if (value === offValue) return 'off';
  if (value === null) throw new TypeError('Retention field received null for a zero-off field');
  return value;
};

interface RetentionDurationControlProps {
  align?: 'start' | 'end' | undefined;
  ariaDescribedBy?: string | undefined;
  className?: string | undefined;
  defaultUnit?: DurationUnit | undefined;
  disabled?: boolean | undefined;
  label: string;
  maximumSeconds?: number | undefined;
  minimumSeconds?: number | undefined;
  multipleOfSeconds?: number | undefined;
  offLabel: string;
  offValue: 0 | null;
  onChange: (value: RetentionValue) => void;
  presets: readonly RetentionPreset[];
  value: RetentionValue;
}

export function RetentionDurationControl({
  align,
  ariaDescribedBy,
  className,
  defaultUnit = 'h',
  disabled = false,
  label,
  maximumSeconds,
  minimumSeconds = 1,
  multipleOfSeconds = 1,
  offLabel,
  offValue,
  onChange,
  presets,
  value,
}: RetentionDurationControlProps) {
  const { t } = useTranslation();

  const retentionValueFor = (raw: RetentionComboboxValue): RetentionValue => {
    if (raw === 'off') return offValue;
    if (typeof raw !== 'number'
      || raw < minimumSeconds
      || raw % multipleOfSeconds !== 0
      || maximumSeconds !== undefined && raw > maximumSeconds) {
      return 'invalid';
    }
    return raw;
  };

  const invalid = value === 'invalid';
  const comboboxValue = comboboxValueFor(value, offValue);
  return <RetentionCombobox
    align={align}
    ariaDescribedBy={ariaDescribedBy}
    className={className}
    defaultUnit={defaultUnit}
    disabled={disabled}
    invalid={invalid}
    label={label}
    offLabel={offLabel}
    onChange={raw => onChange(retentionValueFor(raw))}
    placeholder={t('ui.retention.durationPlaceholder')}
    presets={presets}
    value={comboboxValue}
  />;
}

// Freeform combobox rather than a list plus a second field, so an off-preset
// period stays inside the one control a settings row gives its action.
export function RetentionField({
  description,
  icon,
  ...controlProps
}: Omit<RetentionDurationControlProps, 'align' | 'ariaDescribedBy' | 'className'> & {
  description: string;
  icon: ReactNode;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const errorId = useId();
  const invalid = controlProps.value === 'invalid';
  const action = <RetentionDurationControl
    {...controlProps}
    ariaDescribedBy={invalid ? errorId : undefined}
  />;

  return <>
    <SettingsCard action={action} description={description} header={controlProps.label} icon={icon} />
    {invalid && <Text className={dangerText} id={errorId} role="alert" size={200}>{t('ui.retention.invalid')}</Text>}
  </>;
}
