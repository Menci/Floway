import { useTranslation } from '../../i18n/translation';
import type {
  ResolvedUpstreamOptionValue,
  UpstreamOptionOverrides,
  UpstreamOptionScope,
  UpstreamOptionValues,
} from '@floway-dev/upstream-shared';
import { PresetMenuLink, useOutcomeToasts } from '@floway-dev/web-ui';

const VENDOR_PRESET_OPTION_IDS = [
  'openaiChatCompletionsMaxTokensParam',
  'openaiChatCompletionsDisableThinkingStyle',
  'openaiChatCompletionsContinuousUsageStats',
  'openaiChatCompletionsJsonSchemaFallback',
  'openaiChatCompletionsStrictFieldWhitelist',
] as const;

type VendorPresetOptionId = (typeof VENDOR_PRESET_OPTION_IDS)[number];

type VendorPresetValues = Pick<UpstreamOptionValues, VendorPresetOptionId>;

type VendorPresetId = 'openai' | 'deepseek' | 'qwen' | 'mistral' | 'vllm';

interface ChatCompletionsVendorPreset {
  readonly id: VendorPresetId;
  readonly values: Readonly<VendorPresetValues>;
}

const CHAT_COMPLETIONS_VENDOR_PRESETS: readonly ChatCompletionsVendorPreset[] = [
  {
    id: 'openai',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    },
  },
  {
    id: 'deepseek',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'downgrade-json-object',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    },
  },
  {
    id: 'qwen',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    },
  },
  {
    id: 'mistral',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    },
  },
  {
    id: 'vllm',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: true,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    },
  },
];

export function ChatCompletionsPresetLink({
  onChange,
  overrides,
  parentOptions,
  readOnly,
}: {
  onChange: (next: UpstreamOptionOverrides) => void;
  overrides: UpstreamOptionOverrides;
  parentOptions: Readonly<Record<VendorPresetOptionId, ResolvedUpstreamOptionValue<unknown> | null>>;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();

  let hasLocalOverride = false;
  let parentSource: Exclude<UpstreamOptionScope, 'model'> = 'default';

  for (const id of VENDOR_PRESET_OPTION_IDS) {
    if (parentOptions[id]?.source === 'upstream') parentSource = 'upstream';
    if (overrides[id] !== undefined) hasLocalOverride = true;
  }

  const matched = CHAT_COMPLETIONS_VENDOR_PRESETS.find(preset =>
    VENDOR_PRESET_OPTION_IDS.every(id => (overrides[id] ?? parentOptions[id]?.value) === preset.values[id])) ?? null;

  const clearedToast = parentSource === 'upstream'
    ? t('upstreams.editor.options.presets.restoredInherited')
    : t('upstreams.editor.options.presets.restoredDefault');

  const items = CHAT_COMPLETIONS_VENDOR_PRESETS.map(preset => ({
    id: preset.id,
    label: t(`upstreams.editor.options.presets.items.${preset.id}`),
  }));

  return (
    <PresetMenuLink
      activeId={matched?.id ?? null}
      clearLabel={hasLocalOverride ? t('upstreams.editor.options.presets.clear') : undefined}
      disabled={readOnly}
      items={items}
      onClear={hasLocalOverride
        ? () => {
            const next: UpstreamOptionOverrides = { ...overrides };
            for (const id of VENDOR_PRESET_OPTION_IDS) delete next[id];
            onChange(next);
            toasts.succeed(clearedToast);
          }
        : undefined}
      onSelect={id => {
        if (matched?.id === id) return;
        const preset = CHAT_COMPLETIONS_VENDOR_PRESETS.find(item => item.id === id);
        if (preset === undefined) return;
        onChange({ ...overrides, ...preset.values });
        toasts.succeed(t('upstreams.editor.options.presets.applied', {
          preset: t(`upstreams.editor.options.presets.items.${preset.id}`),
        }));
      }}
      triggerLabel={t('upstreams.editor.options.presets.trigger')}
    />
  );
}
