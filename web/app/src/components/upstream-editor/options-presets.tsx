import { ChevronDown12Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import type {
  ResolvedUpstreamOptionValue,
  UpstreamOptionOverrides,
  UpstreamOptionScope,
  UpstreamOptionValues,
} from '@floway-dev/upstream-shared';
import { useOutcomeToasts } from '@floway-dev/web-ui';
import {
  Link,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  makeStyles,
} from '@floway-dev/web-winui';

export const VENDOR_PRESET_OPTION_IDS = [
  'openaiChatCompletionsMaxTokensParam',
  'openaiChatCompletionsDisableThinkingStyle',
  'openaiChatCompletionsContinuousUsageStats',
  'openaiChatCompletionsJsonSchemaFallback',
  'openaiChatCompletionsStrictFieldWhitelist',
] as const;

export type VendorPresetOptionId = (typeof VENDOR_PRESET_OPTION_IDS)[number];

export type VendorPresetValues = Pick<UpstreamOptionValues, VendorPresetOptionId>;

export type VendorPresetId = 'openai' | 'deepseek' | 'qwen' | 'mistral' | 'vllm';

export interface ChatCompletionsVendorPreset {
  readonly id: VendorPresetId;
  readonly values: Readonly<VendorPresetValues>;
}

export const CHAT_COMPLETIONS_VENDOR_PRESETS: readonly ChatCompletionsVendorPreset[] = [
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
      openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
      openaiChatCompletionsContinuousUsageStats: true,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
    },
  },
];

const useStyles = makeStyles({
  // Reserve 5px on both inline edges so `.fui-Link`'s `-5px` inline margin
  // (`web/winui/src/winui/controls/field.css.ts`) keeps its painted focus rect
  // inside the surrounding `ScrollArea` scrollport without clipping.
  linkSlot: {
    display: 'inline-flex',
    paddingInline: '5px',
  },
  linkTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontSize: 'var(--fontSizeBase200)',
    lineHeight: 'var(--lineHeightBase200)',
  },
});

export const matchChatCompletionsVendorPreset = (
  effective: Readonly<Partial<VendorPresetValues>>,
): ChatCompletionsVendorPreset | null => {
  for (const preset of CHAT_COMPLETIONS_VENDOR_PRESETS) {
    if (VENDOR_PRESET_OPTION_IDS.every(id => effective[id] === preset.values[id])) {
      return preset;
    }
  }
  return null;
};

type ParentPresetOption = ResolvedUpstreamOptionValue<UpstreamOptionValues[VendorPresetOptionId]> | null;

export function ChatCompletionsPresetLink({
  onApply,
  onClear,
  overrides,
  parentOptions,
  readOnly,
}: {
  onApply: (values: Readonly<VendorPresetValues>) => void;
  onClear: () => void;
  overrides: UpstreamOptionOverrides;
  parentOptions: Readonly<Record<VendorPresetOptionId, ParentPresetOption>>;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const toasts = useOutcomeToasts();

  const effective: Partial<Record<VendorPresetOptionId, UpstreamOptionValues[VendorPresetOptionId]>> = {};
  let hasLocalOverride = false;
  let parentSource: Exclude<UpstreamOptionScope, 'model'> = 'default';

  for (const id of VENDOR_PRESET_OPTION_IDS) {
    const parent = parentOptions[id];
    if (parent?.source === 'upstream') parentSource = 'upstream';
    const local = overrides[id];
    if (local !== undefined) {
      hasLocalOverride = true;
      effective[id] = local;
    } else if (parent !== null) {
      effective[id] = parent.value;
    }
  }

  const matched = matchChatCompletionsVendorPreset(effective as Readonly<Partial<VendorPresetValues>>);
  const clearedToast = parentSource === 'upstream'
    ? t('upstreams.editor.options.presets.restoredInherited')
    : t('upstreams.editor.options.presets.restoredDefault');

  return (
    <span className={styles.linkSlot}>
      <Menu
        checkedValues={{ preset: matched !== null ? [matched.id] : [] }}
        hasCheckmarks
        positioning={{ position: 'below', align: 'end' }}
      >
        <MenuTrigger disableButtonEnhancement>
          <Link
            as="button"
            className={styles.linkTrigger}
            disabled={readOnly}
            type="button"
          >
            <span>{t('upstreams.editor.options.presets.trigger')}</span>
            <ChevronDown12Regular />
          </Link>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            {CHAT_COMPLETIONS_VENDOR_PRESETS.map(preset => {
              const label = t(`upstreams.editor.options.presets.items.${preset.id}`);
              return (
                <MenuItemRadio
                  key={preset.id}
                  name="preset"
                  onClick={() => {
                    if (matched?.id === preset.id) return;
                    onApply(preset.values);
                    toasts.succeed(t('upstreams.editor.options.presets.applied', { preset: label }));
                  }}
                  value={preset.id}
                >
                  {label}
                </MenuItemRadio>
              );
            })}
            {hasLocalOverride && (
              <>
                <MenuDivider />
                <MenuItem
                  onClick={() => {
                    onClear();
                    toasts.succeed(clearedToast);
                  }}
                >
                  {t('upstreams.editor.options.presets.clear')}
                </MenuItem>
              </>
            )}
          </MenuList>
        </MenuPopover>
      </Menu>
    </span>
  );
}
