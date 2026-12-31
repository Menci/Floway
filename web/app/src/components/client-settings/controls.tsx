import { type TFunction, useTranslation } from '../../i18n/translation';
import type {
  ClientSettingsScope,
  ResolvedSettingValue,
} from '@floway-dev/gateway-contracts';
import { Dropdown, LISTBOX_POSITIONING } from '@floway-dev/web-ui';
import { Option } from '@floway-dev/web-winui';

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;
export const INHERIT_CHOICE = '__inherit__';

export const formatInheritedLabel = (
  valueLabel: string,
  source: ClientSettingsScope,
  t: TFunction,
): string => t('settings.client.inheritedValue', {
  value: valueLabel,
  source: t(`settings.client.sources.${source}`),
});

export interface ChoiceOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly onClick?: (() => void) | undefined;
}

export function ChoiceDropdown<T extends string>({
  disabled,
  label,
  onSelect,
  options,
  value,
}: {
  disabled: boolean;
  label: string;
  onSelect: (value: T) => void;
  options: readonly ChoiceOption<T>[];
  value: T;
}) {
  const selectedLabel = options.find(option => option.value === value)?.label ?? value;
  return (
    <Dropdown
      aria-label={label}
      disabled={disabled}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue !== undefined) onSelect(data.optionValue as T);
      }}
      positioning={DROPDOWN_POSITIONING}
      selectedOptions={[value]}
      value={selectedLabel}
    >
      {options.map(option => (
        <Option
          key={option.value}
          {...(option.onClick ? { onClick: option.onClick } : {})}
          text={option.label}
          value={option.value}
        >
          {option.label}
        </Option>
      ))}
    </Dropdown>
  );
}

export function OverridableSelectDropdown<T extends string>({
  disabled,
  label,
  labels,
  onChange,
  options,
  parent,
  value,
}: {
  disabled: boolean;
  label: string;
  labels?: Readonly<Partial<Record<T, string>>> | undefined;
  onChange: (next: T | undefined) => void;
  options: readonly T[];
  parent: ResolvedSettingValue<T>;
  value: T | undefined;
}) {
  const { t } = useTranslation();
  const labelOf = (item: T): string => labels?.[item] ?? item;
  const inheritLabel = formatInheritedLabel(labelOf(parent.value), parent.source, t);
  return (
    <ChoiceDropdown<T | typeof INHERIT_CHOICE>
      disabled={disabled}
      label={label}
      onSelect={selected => onChange(selected === INHERIT_CHOICE ? undefined : selected)}
      options={[
        { value: INHERIT_CHOICE, label: inheritLabel },
        ...options.map(option => ({ value: option, label: labelOf(option) })),
      ]}
      value={value ?? INHERIT_CHOICE}
    />
  );
}

export function OverridableBooleanDropdown({
  disabled,
  label,
  onChange,
  parent,
  value,
}: {
  disabled: boolean;
  label: string;
  onChange: (next: boolean | undefined) => void;
  parent: ResolvedSettingValue<boolean>;
  value: boolean | undefined;
}) {
  const { t } = useTranslation();
  return (
    <OverridableSelectDropdown<'on' | 'off'>
      disabled={disabled}
      label={label}
      labels={{ on: t('ui.on'), off: t('ui.off') }}
      onChange={next => onChange(next === undefined ? undefined : next === 'on')}
      options={['on', 'off']}
      parent={{ value: parent.value ? 'on' : 'off', source: parent.source }}
      value={value === undefined ? undefined : (value ? 'on' : 'off')}
    />
  );
}
