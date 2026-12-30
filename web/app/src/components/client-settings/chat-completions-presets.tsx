import { useTranslation } from '../../i18n/translation';
import type { ClientSettingsDraft } from './draft';
import type {
  ClientSettingsOverrides,
  ResolvedClientSettings,
} from '@floway-dev/gateway-contracts';
import { PresetMenuLink, useOutcomeToasts } from '@floway-dev/web-ui';

const CLIENT_PRESET_SETTING_KEYS = [
  'openaiChatCompletionsReasoningTextField',
  'openaiChatCompletionsRoundTripSidecar',
  'openaiChatCompletionsNormalizeSameProtocolReasoning',
] as const;

type ClientPresetSettingKey = (typeof CLIENT_PRESET_SETTING_KEYS)[number];
type ClientPresetValues = Required<Pick<ClientSettingsOverrides, ClientPresetSettingKey>>;
type ClientPresetId = 'openrouter' | 'deepseek' | 'copilot' | 'plain';

interface ChatCompletionsClientPreset {
  readonly id: ClientPresetId;
  readonly values: Readonly<ClientPresetValues>;
}

const CHAT_COMPLETIONS_CLIENT_PRESETS: readonly ChatCompletionsClientPreset[] = [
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

export function ChatCompletionsClientPresetLink({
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
  const toasts = useOutcomeToasts();

  const hasLocalOverride = CLIENT_PRESET_SETTING_KEYS.some(key => value[key] !== undefined);
  const hasInheritedParent = CLIENT_PRESET_SETTING_KEYS.some(key => parent[key].source !== 'default');
  const matched = CHAT_COMPLETIONS_CLIENT_PRESETS.find(preset =>
    CLIENT_PRESET_SETTING_KEYS.every(key => (value[key] ?? parent[key].value) === preset.values[key])) ?? null;

  const clearedToast = hasInheritedParent
    ? t('settings.client.openaiChatCompletionsPresets.restoredInherited')
    : t('settings.client.openaiChatCompletionsPresets.restoredDefault');

  const items = CHAT_COMPLETIONS_CLIENT_PRESETS.map(preset => ({
    id: preset.id,
    label: t(`settings.client.openaiChatCompletionsPresets.items.${preset.id}`),
  }));

  return (
    <PresetMenuLink
      activeId={matched?.id ?? null}
      clearLabel={hasLocalOverride ? t('settings.client.openaiChatCompletionsPresets.clear') : undefined}
      disabled={disabled}
      items={items}
      onClear={hasLocalOverride
        ? () => {
            const next: Record<string, unknown> = { ...value };
            for (const key of CLIENT_PRESET_SETTING_KEYS) delete next[key];
            onChange(next as ClientSettingsDraft);
            toasts.succeed(clearedToast);
          }
        : undefined}
      onSelect={id => {
        if (matched?.id === id) return;
        const preset = CHAT_COMPLETIONS_CLIENT_PRESETS.find(item => item.id === id);
        if (preset === undefined) return;
        onChange({ ...value, ...preset.values });
        toasts.succeed(t('settings.client.openaiChatCompletionsPresets.applied', {
          preset: t(`settings.client.openaiChatCompletionsPresets.items.${preset.id}`),
        }));
      }}
      triggerLabel={t('settings.client.openaiChatCompletionsPresets.trigger')}
    />
  );
}
