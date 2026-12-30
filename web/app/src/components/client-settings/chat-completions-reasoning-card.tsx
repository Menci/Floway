import { BrainCircuit24Regular } from '@fluentui/react-icons';
import { useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import type { ClientSettingsDraft } from './draft';
import {
  formatInheritedLabel,
  OverridableSelectDropdown,
  TriStateBooleanDropdown,
} from './overridable-controls';
import {
  OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES,
  OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES,
  type ClientSettingsOverrides,
  type ClientSettingsScope,
  type OpenAIChatCompletionsReasoningTextField,
  type OpenAIChatCompletionsRoundTripSidecar,
  type ResolvedClientSettings,
} from '@floway-dev/gateway-contracts';
import {
  Dropdown,
  LISTBOX_POSITIONING,
  SettingsExpander,
  SettingsExpanderItem,
} from '@floway-dev/web-ui';
import { Option } from '@floway-dev/web-winui';

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;
const INHERIT_CHOICE = '__inherit__';

const SETTING_KEYS = [
  'openaiChatCompletionsReasoningTextField',
  'openaiChatCompletionsRoundTripSidecar',
  'openaiChatCompletionsNormalizeSameProtocolReasoning',
] as const;

type SettingKey = (typeof SETTING_KEYS)[number];
type PresetValues = Required<Pick<ClientSettingsOverrides, SettingKey>>;
type PresetId = 'openrouter' | 'deepseek' | 'copilot' | 'plain';
type HeaderChoice = typeof INHERIT_CHOICE | PresetId | 'custom';

interface ReasoningPreset {
  readonly id: PresetId;
  readonly values: Readonly<PresetValues>;
}

const REASONING_PRESETS: readonly ReasoningPreset[] = [
  {
    id: 'openrouter',
    values: {
      openaiChatCompletionsReasoningTextField: 'reasoning_text',
      openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    },
  },
  {
    id: 'deepseek',
    values: {
      openaiChatCompletionsReasoningTextField: 'reasoning_content',
      openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    },
  },
  {
    id: 'copilot',
    values: {
      openaiChatCompletionsReasoningTextField: 'reasoning_text',
      openaiChatCompletionsRoundTripSidecar: 'reasoning_opaque',
      openaiChatCompletionsNormalizeSameProtocolReasoning: true,
    },
  },
  {
    id: 'plain',
    values: {
      openaiChatCompletionsReasoningTextField: 'reasoning',
      openaiChatCompletionsRoundTripSidecar: 'off',
      openaiChatCompletionsNormalizeSameProtocolReasoning: false,
    },
  },
];

const SOURCE_RANK: Readonly<Record<ClientSettingsScope, number>> = {
  default: 0,
  global: 1,
  user: 2,
  key: 3,
};

const matchPreset = (values: Readonly<PresetValues>): PresetId | null =>
  REASONING_PRESETS.find(preset =>
    SETTING_KEYS.every(key => values[key] === preset.values[key]))?.id ?? null;

const highestParentSource = (parent: ResolvedClientSettings): ClientSettingsScope => {
  let highest: ClientSettingsScope = 'default';
  for (const key of SETTING_KEYS) {
    const source = parent[key].source;
    if (SOURCE_RANK[source] > SOURCE_RANK[highest]) highest = source;
  }
  return highest;
};

export function OpenAIChatCompletionsReasoningCard({
  disabled,
  onChange,
  parent,
  value,
}: {
  disabled: boolean;
  onChange: (next: ClientSettingsDraft) => void;
  parent: ResolvedClientSettings;
  value: ClientSettingsDraft;
}) {
  const { t } = useTranslation();
  const [explicitCustom, setExplicitCustom] = useState(false);

  const hasLocalOverride = SETTING_KEYS.some(key => value[key] !== undefined);
  const parentValues: PresetValues = {
    openaiChatCompletionsReasoningTextField: parent.openaiChatCompletionsReasoningTextField.value,
    openaiChatCompletionsRoundTripSidecar: parent.openaiChatCompletionsRoundTripSidecar.value,
    openaiChatCompletionsNormalizeSameProtocolReasoning: parent.openaiChatCompletionsNormalizeSameProtocolReasoning.value,
  };
  const effectiveValues: PresetValues = {
    openaiChatCompletionsReasoningTextField:
      value.openaiChatCompletionsReasoningTextField ?? parentValues.openaiChatCompletionsReasoningTextField,
    openaiChatCompletionsRoundTripSidecar:
      value.openaiChatCompletionsRoundTripSidecar ?? parentValues.openaiChatCompletionsRoundTripSidecar,
    openaiChatCompletionsNormalizeSameProtocolReasoning:
      value.openaiChatCompletionsNormalizeSameProtocolReasoning
      ?? parentValues.openaiChatCompletionsNormalizeSameProtocolReasoning,
  };

  const customLabel = t('settings.client.openaiChatCompletionsReasoning.custom');
  const presetLabel = (id: PresetId) => t(`settings.client.openaiChatCompletionsReasoning.presets.${id}`);

  const parentPreset = matchPreset(parentValues);
  const inheritLabel = formatInheritedLabel(
    parentPreset === null ? customLabel : presetLabel(parentPreset),
    highestParentSource(parent),
    t,
  );

  const effectivePreset = matchPreset(effectiveValues);
  const headerChoice: HeaderChoice = hasLocalOverride
    ? (explicitCustom || effectivePreset === null ? 'custom' : effectivePreset)
    : (explicitCustom ? 'custom' : INHERIT_CHOICE);

  const headerLabels: Record<HeaderChoice, string> = {
    [INHERIT_CHOICE]: inheritLabel,
    openrouter: presetLabel('openrouter'),
    deepseek: presetLabel('deepseek'),
    copilot: presetLabel('copilot'),
    plain: presetLabel('plain'),
    custom: customLabel,
  };

  const handleHeaderSelect = (selected: HeaderChoice) => {
    if (selected === INHERIT_CHOICE) {
      setExplicitCustom(false);
      const next: Record<string, unknown> = { ...value };
      for (const key of SETTING_KEYS) delete next[key];
      onChange(next as ClientSettingsDraft);
      return;
    }
    if (selected === 'custom') {
      setExplicitCustom(true);
      return;
    }
    setExplicitCustom(false);
    const preset = REASONING_PRESETS.find(item => item.id === selected);
    if (preset !== undefined) {
      onChange({ ...value, ...preset.values });
    }
  };

  const normalizeInheritLabel = formatInheritedLabel(
    t(parent.openaiChatCompletionsNormalizeSameProtocolReasoning.value ? 'ui.on' : 'ui.off'),
    parent.openaiChatCompletionsNormalizeSameProtocolReasoning.source,
    t,
  );

  const headerTitle = t('settings.client.openaiChatCompletionsReasoning.title');

  const action = (
    <Dropdown
      aria-label={headerTitle}
      disabled={disabled}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        handleHeaderSelect(data.optionValue as HeaderChoice);
      }}
      positioning={DROPDOWN_POSITIONING}
      selectedOptions={[headerChoice]}
      value={headerLabels[headerChoice]}
    >
      <Option text={inheritLabel} value={INHERIT_CHOICE}>{inheritLabel}</Option>
      {REASONING_PRESETS.map(preset => (
        <Option key={preset.id} text={headerLabels[preset.id]} value={preset.id}>
          {headerLabels[preset.id]}
        </Option>
      ))}
      <Option text={customLabel} value="custom">{customLabel}</Option>
    </Dropdown>
  );

  return (
    <SettingsExpander
      action={action}
      contentFlush
      description={t('settings.client.openaiChatCompletionsReasoning.description')}
      expandable
      header={headerTitle}
      icon={<BrainCircuit24Regular />}
      revealOn={explicitCustom}
    >
      <SettingsExpanderItem
        action={(
          <OverridableSelectDropdown<OpenAIChatCompletionsReasoningTextField>
            disabled={disabled}
            label={t('settings.client.openaiChatCompletionsReasoning.textField.title')}
            labels={{
              reasoning_text: 'reasoning_text',
              reasoning_content: 'reasoning_content',
              reasoning: 'reasoning',
            }}
            onChange={next => {
              const { openaiChatCompletionsReasoningTextField: _prev, ...rest } = value;
              onChange(next === undefined ? rest : { ...rest, openaiChatCompletionsReasoningTextField: next });
            }}
            options={OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES}
            parent={parent.openaiChatCompletionsReasoningTextField}
            value={value.openaiChatCompletionsReasoningTextField}
          />
        )}
        description={t('settings.client.openaiChatCompletionsReasoning.textField.description')}
        header={t('settings.client.openaiChatCompletionsReasoning.textField.title')}
      />

      <SettingsExpanderItem
        action={(
          <OverridableSelectDropdown<OpenAIChatCompletionsRoundTripSidecar>
            disabled={disabled}
            label={t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.title')}
            labels={{
              reasoning_details: 'reasoning_details',
              reasoning_opaque: 'reasoning_opaque',
              thinking_blocks: 'thinking_blocks',
              off: t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.options.off'),
            }}
            onChange={next => {
              const { openaiChatCompletionsRoundTripSidecar: _prev, ...rest } = value;
              onChange(next === undefined ? rest : { ...rest, openaiChatCompletionsRoundTripSidecar: next });
            }}
            options={OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES}
            parent={parent.openaiChatCompletionsRoundTripSidecar}
            value={value.openaiChatCompletionsRoundTripSidecar}
          />
        )}
        description={t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.description')}
        header={t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.title')}
      />

      <SettingsExpanderItem
        action={(
          <TriStateBooleanDropdown
            disabled={disabled}
            inheritLabel={normalizeInheritLabel}
            label={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title')}
            onChange={next => {
              const { openaiChatCompletionsNormalizeSameProtocolReasoning: _prev, ...rest } = value;
              onChange(next === undefined ? rest : { ...rest, openaiChatCompletionsNormalizeSameProtocolReasoning: next });
            }}
            value={value.openaiChatCompletionsNormalizeSameProtocolReasoning}
          />
        )}
        description={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.description')}
        header={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title')}
      />
    </SettingsExpander>
  );
}
