import { ChevronDown12Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import type { ClientSettingsDraft } from './draft';
import type {
  OpenAIChatCompletionsReasoningTextField,
  OpenAIChatCompletionsRoundTripSidecar,
  ResolvedClientSettings,
} from '@floway-dev/gateway-contracts';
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

type ClientPresetId = 'openrouter' | 'deepseek' | 'copilot' | 'plain';

interface ChatCompletionsClientPreset {
  readonly id: ClientPresetId;
  readonly values: {
    readonly openaiChatCompletionsReasoningTextField: OpenAIChatCompletionsReasoningTextField;
    readonly openaiChatCompletionsRoundTripSidecar: OpenAIChatCompletionsRoundTripSidecar;
    readonly openaiChatCompletionsNormalizeSameProtocolReasoning: boolean;
  };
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
  const styles = useStyles();
  const toasts = useOutcomeToasts();

  const hasLocalOverride =
    value.openaiChatCompletionsReasoningTextField !== undefined
    || value.openaiChatCompletionsRoundTripSidecar !== undefined
    || value.openaiChatCompletionsNormalizeSameProtocolReasoning !== undefined;

  const hasInheritedParent =
    parent.openaiChatCompletionsReasoningTextField.source !== 'default'
    || parent.openaiChatCompletionsRoundTripSidecar.source !== 'default'
    || parent.openaiChatCompletionsNormalizeSameProtocolReasoning.source !== 'default';

  const effectiveReasoningField = value.openaiChatCompletionsReasoningTextField
    ?? parent.openaiChatCompletionsReasoningTextField.value;
  const effectiveSidecar = value.openaiChatCompletionsRoundTripSidecar
    ?? parent.openaiChatCompletionsRoundTripSidecar.value;
  const effectiveNormalizeSameProtocol = value.openaiChatCompletionsNormalizeSameProtocolReasoning
    ?? parent.openaiChatCompletionsNormalizeSameProtocolReasoning.value;

  const matched = CHAT_COMPLETIONS_CLIENT_PRESETS.find(preset =>
    preset.values.openaiChatCompletionsReasoningTextField === effectiveReasoningField
    && preset.values.openaiChatCompletionsRoundTripSidecar === effectiveSidecar
    && preset.values.openaiChatCompletionsNormalizeSameProtocolReasoning === effectiveNormalizeSameProtocol) ?? null;

  const clearedToast = hasInheritedParent
    ? t('settings.client.openaiChatCompletionsPresets.restoredInherited')
    : t('settings.client.openaiChatCompletionsPresets.restoredDefault');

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
            disabled={disabled}
            type="button"
          >
            <span>{t('settings.client.openaiChatCompletionsPresets.trigger')}</span>
            <ChevronDown12Regular />
          </Link>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            {CHAT_COMPLETIONS_CLIENT_PRESETS.map(preset => {
              const label = t(`settings.client.openaiChatCompletionsPresets.items.${preset.id}`);
              return (
                <MenuItemRadio
                  key={preset.id}
                  name="preset"
                  onClick={() => {
                    if (matched?.id === preset.id) return;
                    onChange({ ...value, ...preset.values });
                    toasts.succeed(t('settings.client.openaiChatCompletionsPresets.applied', { preset: label }));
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
                    const {
                      openaiChatCompletionsReasoningTextField: _f,
                      openaiChatCompletionsRoundTripSidecar: _s,
                      openaiChatCompletionsNormalizeSameProtocolReasoning: _n,
                      ...rest
                    } = value;
                    onChange(rest);
                    toasts.succeed(clearedToast);
                  }}
                >
                  {t('settings.client.openaiChatCompletionsPresets.clear')}
                </MenuItem>
              </>
            )}
          </MenuList>
        </MenuPopover>
      </Menu>
    </span>
  );
}
