import { useId } from 'react';
import type { ReactNode } from 'react';

import { useDangerTextClass } from './danger';
import { RetentionCombobox, type RetentionComboboxValue, type RetentionPreset } from './retention-combobox';
import type { DurationUnit } from './retention-mask';
import { SettingsCard } from './settings-card';
import { useTranslation } from './translation';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

// `null` and `0` both mean "off" depending on the field; the gateway
// distinguishes them, so the caller says which one this control emits.
export type RetentionValue = number | null | 'invalid';

export const parsedRetention = <T extends number | null>(value: T | 'invalid'): T => {
  if (value === 'invalid') throw new TypeError('Unparseable retention reached the request body');
  return value;
};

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
    onChange={raw => {
      const next = retentionValueFor(raw);
      onChange(next);
      return comboboxValueFor(next, offValue);
    }}
    placeholder={t('ui.retention.durationPlaceholder')}
    presets={presets}
    value={comboboxValue}
  />;
}

// Freeform combobox rather than a list plus a second field, so an off-preset
// period stays inside the 240 a settings row gives its action.
// https://github.com/microsoft/PowerToys/blob/70e0fc22952c79c6e12dce4096f4b0692ded9d90/src/settings-ui/Settings.UI/SettingsXAML/App.xaml#L68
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
