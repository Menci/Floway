import { useState, type ReactNode } from 'react';

import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { Dropdown, LISTBOX_POSITIONING } from '../ui/fluent-form-controls';
import { SettingsCard, SettingsExpander, SettingsExpanderItem } from '../ui/settings-card';
import type {
  ClientSettingsScope,
  ProtocolOverridableOverride,
  ResolvedProtocolOverridable,
  ResolvedSettingValue,
} from '@floway-dev/protocols/browser';

const { Option } = fluentComponents;

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;

export const formatInheritedLabel = (
  valueLabel: string,
  source: ClientSettingsScope,
  t: TFunction,
): string => t('settings.client.inheritedValue', {
  value: valueLabel,
  source: t(`settings.client.sources.${source}`),
});

type TriStateChoice = 'inherit' | 'on' | 'off';

const triStateChoiceFor = (value: boolean | undefined): TriStateChoice =>
  value === undefined ? 'inherit' : value ? 'on' : 'off';

function TriStateBooleanDropdown({
  disabled,
  inheritLabel,
  label,
  onChange,
  value,
}: {
  disabled: boolean;
  inheritLabel: string;
  label: string;
  onChange: (next: boolean | undefined) => void;
  value: boolean | undefined;
}) {
  const { t } = useTranslation();
  const choice = triStateChoiceFor(value);
  const labels: Record<TriStateChoice, string> = {
    inherit: inheritLabel,
    on: t('common.on'),
    off: t('common.off'),
  };

  return (
    <Dropdown
      aria-label={label}
      disabled={disabled}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        const selected = data.optionValue as TriStateChoice;
        onChange(selected === 'inherit' ? undefined : selected === 'on');
      }}
      positioning={DROPDOWN_POSITIONING}
      selectedOptions={[choice]}
      value={labels[choice]}
    >
      <Option text={labels.inherit} value="inherit">{labels.inherit}</Option>
      <Option text={labels.on} value="on">{labels.on}</Option>
      <Option text={labels.off} value="off">{labels.off}</Option>
    </Dropdown>
  );
}

export function OverridableBooleanCard({
  description,
  disabled = false,
  header,
  icon,
  onChange,
  parent,
  value,
}: {
  description: string;
  disabled?: boolean | undefined;
  header: string;
  icon: ReactNode;
  onChange: (next: boolean | undefined) => void;
  parent: ResolvedSettingValue<boolean>;
  value: boolean | undefined;
}) {
  const { t } = useTranslation();
  const inheritLabel = formatInheritedLabel(
    t(parent.value ? 'common.on' : 'common.off'),
    parent.source,
    t,
  );

  return (
    <SettingsCard
      action={<TriStateBooleanDropdown
        disabled={disabled}
        inheritLabel={inheritLabel}
        label={header}
        onChange={onChange}
        value={value}
      />}
      description={description}
      header={header}
      icon={icon}
    />
  );
}

const INHERIT_OPTION_VALUE = '__inherit__';

export interface OverridableSelectOption<T extends string> {
  readonly label: string;
  readonly value: T;
}

export function OverridableSelectCard<T extends string>({
  description,
  disabled = false,
  header,
  icon,
  onChange,
  options,
  parent,
  value,
}: {
  description: string;
  disabled?: boolean | undefined;
  header: string;
  icon: ReactNode;
  onChange: (next: T | undefined) => void;
  options: readonly OverridableSelectOption<T>[];
  parent: ResolvedSettingValue<T>;
  value: T | undefined;
}) {
  const { t } = useTranslation();
  const labelFor = (optionValue: T): string =>
    options.find(option => option.value === optionValue)?.label ?? optionValue;
  const inheritLabel = formatInheritedLabel(labelFor(parent.value), parent.source, t);
  const selectedChoice = value ?? INHERIT_OPTION_VALUE;
  const selectedLabel = value === undefined ? inheritLabel : labelFor(value);

  return (
    <SettingsCard
      action={(
        <Dropdown
          aria-label={header}
          disabled={disabled}
          listWidth="content"
          onOptionSelect={(_, data) => {
            if (data.optionValue === undefined) return;
            onChange(data.optionValue === INHERIT_OPTION_VALUE ? undefined : (data.optionValue as T));
          }}
          positioning={DROPDOWN_POSITIONING}
          selectedOptions={[selectedChoice]}
          value={selectedLabel}
        >
          <Option text={inheritLabel} value={INHERIT_OPTION_VALUE}>{inheritLabel}</Option>
          {options.map(option => (
            <Option key={option.value} text={option.label} value={option.value}>{option.label}</Option>
          ))}
        </Dropdown>
      )}
      description={description}
      header={header}
      icon={icon}
    />
  );
}

type ProtocolTopChoice = 'inherit' | 'on' | 'off' | 'per-protocol';

const protocolTopChoiceFor = <P extends string>(
  value: ProtocolOverridableOverride<boolean, P> | undefined,
): ProtocolTopChoice => {
  if (value === undefined) return 'inherit';
  if (value.mode === 'per-protocol') return 'per-protocol';
  return value.value ? 'on' : 'off';
};

// Reusable multi-level per-protocol boolean card. Stays a plain `SettingsCard`
// when uniform or inheriting a uniform parent value, and upgrades to a
// `SettingsExpander` with one row per protocol whenever `per-protocol` is
// selected directly or inherited from an ancestor scope.
export function ProtocolOverridableBooleanCard<P extends string>({
  description,
  disabled = false,
  header,
  icon,
  onChange,
  parent,
  protocolLabel,
  protocols,
  value,
}: {
  description: string;
  disabled?: boolean | undefined;
  header: string;
  icon: ReactNode;
  onChange: (next: ProtocolOverridableOverride<boolean, P> | undefined) => void;
  parent: ResolvedProtocolOverridable<boolean, P>;
  protocolLabel: (protocol: P) => string;
  protocols: readonly P[];
  value: ProtocolOverridableOverride<boolean, P> | undefined;
}) {
  const { t } = useTranslation();
  const [explicitPerProtocol, setExplicitPerProtocol] = useState(() => value?.mode === 'per-protocol');
  if (value === undefined && explicitPerProtocol) {
    setExplicitPerProtocol(false);
  }

  const topChoice = protocolTopChoiceFor(value);
  const inheritTopLabel = parent.mode === 'per-protocol'
    ? formatInheritedLabel(t('settings.client.perProtocol'), parent.source, t)
    : formatInheritedLabel(t(parent.value ? 'common.on' : 'common.off'), parent.source, t);

  const topLabels: Record<ProtocolTopChoice, string> = {
    inherit: inheritTopLabel,
    on: t('common.on'),
    off: t('common.off'),
    'per-protocol': t('settings.client.perProtocol'),
  };

  const handleTopSelect = (selected: ProtocolTopChoice) => {
    if (selected === 'per-protocol') {
      setExplicitPerProtocol(true);
      onChange({
        mode: 'per-protocol',
        protocols: value?.mode === 'per-protocol' ? { ...value.protocols } : ({} as Partial<Record<P, boolean>>),
      });
      return;
    }
    setExplicitPerProtocol(false);
    if (selected === 'inherit') {
      onChange(undefined);
      return;
    }
    onChange({ mode: 'all', value: selected === 'on' });
  };

  const handleProtocolChange = (protocol: P, nextValue: boolean | undefined) => {
    const existing: Partial<Record<P, boolean>> = value?.mode === 'per-protocol' ? { ...value.protocols } : {};
    if (nextValue === undefined) delete existing[protocol];
    else existing[protocol] = nextValue;
    if (!explicitPerProtocol && parent.mode === 'per-protocol' && Object.keys(existing).length === 0) {
      onChange(undefined);
      return;
    }
    onChange({ mode: 'per-protocol', protocols: existing });
  };

  const action = (
    <Dropdown
      aria-label={header}
      disabled={disabled}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        handleTopSelect(data.optionValue as ProtocolTopChoice);
      }}
      positioning={DROPDOWN_POSITIONING}
      selectedOptions={[topChoice]}
      value={topLabels[topChoice]}
    >
      <Option text={topLabels.inherit} value="inherit">{topLabels.inherit}</Option>
      <Option text={topLabels.on} value="on">{topLabels.on}</Option>
      <Option text={topLabels.off} value="off">{topLabels.off}</Option>
      <Option
        onClick={() => setExplicitPerProtocol(true)}
        text={topLabels['per-protocol']}
        value="per-protocol"
      >
        {topLabels['per-protocol']}
      </Option>
    </Dropdown>
  );

  const expandable = value?.mode === 'per-protocol' || (value === undefined && parent.mode === 'per-protocol');

  return (
    <SettingsExpander
      action={action}
      contentFlush
      description={description}
      expandable={expandable}
      header={header}
      icon={icon}
      revealOn={value?.mode === 'per-protocol'}
    >
      {expandable
        ? protocols.map(protocol => {
            const inherited = parent.byProtocol[protocol];
            const rowLabel = protocolLabel(protocol);
            const rowInheritLabel = formatInheritedLabel(
              t(inherited.value ? 'common.on' : 'common.off'),
              inherited.source,
              t,
            );
            const rowValue = value?.mode === 'per-protocol' ? value.protocols[protocol] : undefined;
            return (
              <SettingsExpanderItem
                key={protocol}
                action={<TriStateBooleanDropdown
                  disabled={disabled}
                  inheritLabel={rowInheritLabel}
                  label={`${header}: ${rowLabel}`}
                  onChange={next => handleProtocolChange(protocol, next)}
                  value={rowValue}
                />}
                header={rowLabel}
              />
            );
          })
        : null}
    </SettingsExpander>
  );
}
