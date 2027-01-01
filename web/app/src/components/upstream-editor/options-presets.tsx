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

const VENDOR_PRESET_OPTION_IDS = [
  'openaiChatCompletionsMaxTokensParam',
  'openaiChatCompletionsDisableThinkingStyle',
  'openaiChatCompletionsContinuousUsageStats',
  'openaiChatCompletionsJsonSchemaFallback',
  'openaiChatCompletionsStrictFieldWhitelist',
  'openaiChatCompletionsToolResultMedia',
  'openaiChatCompletionsCustomTools',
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
      openaiChatCompletionsToolResultMedia: 'hoist-to-user',
      openaiChatCompletionsCustomTools: 'native',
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
      openaiChatCompletionsToolResultMedia: 'inline',
      openaiChatCompletionsCustomTools: 'shim',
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
      openaiChatCompletionsToolResultMedia: 'hoist-to-user',
      openaiChatCompletionsCustomTools: 'shim',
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
      openaiChatCompletionsToolResultMedia: 'hoist-to-user',
      openaiChatCompletionsCustomTools: 'shim',
    },
  },
  {
    id: 'vllm',
    values: {
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: true,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
      openaiChatCompletionsToolResultMedia: 'hoist-to-user',
      openaiChatCompletionsCustomTools: 'shim',
    },
  },
];

const useStyles = makeStyles({
  // Offset `.fui-Link`'s `-5px` inline margin (`web/winui/src/winui/controls/field.css.ts`)
  // so its painted focus rect stays inside the surrounding `ScrollArea` scrollport.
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
  const styles = useStyles();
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
                    onChange({ ...overrides, ...preset.values });
                    toasts.succeed(t('upstreams.editor.options.presets.applied', {
                      count: VENDOR_PRESET_OPTION_IDS.length,
                      preset: label,
                    }));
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
                    const next: UpstreamOptionOverrides = { ...overrides };
                    for (const id of VENDOR_PRESET_OPTION_IDS) delete next[id];
                    onChange(next);
                    toasts.succeed(clearedToast);
                  }}
                >
                  {t('upstreams.editor.options.presets.clear', { count: VENDOR_PRESET_OPTION_IDS.length })}
                </MenuItem>
              </>
            )}
          </MenuList>
        </MenuPopover>
      </Menu>
    </span>
  );
}
