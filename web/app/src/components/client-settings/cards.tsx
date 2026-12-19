import { ArrowShuffle24Regular, ArrowSortDownLines24Regular, Database24Regular, Flash24Regular, Pulse24Regular, Timer24Regular } from '@fluentui/react-icons';
import { useCallback, useId } from 'react';

import { useTranslation } from '../../i18n/translation';
import { CodexAutoApprovalCard, type CodexModelsPreview } from './codex-auto-approval-card';
import type { ClientSettingsDraft, DraftOpenAIResponsesRetention } from './draft';
import {
  formatInheritedLabel,
  OverridableBooleanCard,
  OverridableSelectCard,
  ProtocolOverridableBooleanCard,
} from './overridable-controls';
import {
  ANTHROPIC_MESSAGES_CACHE_TTL_VALUES,
  isOpenAIResponsesRetentionSeconds,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAM_ITEM_SERIALIZATION_VALUES,
  STREAMING_HTTP_PROTOCOLS,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrideScope,
  type ResolvedClientSettings,
  type ResolvedSettingValue,
  type StreamItemSerialization,
  type StreamingHttpProtocol,
} from '@floway-dev/gateway-contracts';
import {
  OutcomeMessageBar,
  RetentionCombobox,
  SettingsCard,
  TIGHT_STACK_CLASS,
  useDangerTextClass,
  useFormatRetentionSeconds,
  type RetentionComboboxValue,
} from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

const OPENAI_RESPONSES_RETENTION_PRESETS = [
  { seconds: 7 * OPENAI_RESPONSES_RETENTION_STEP_SECONDS },
  { seconds: 30 * OPENAI_RESPONSES_RETENTION_STEP_SECONDS },
] as const;

const comboboxValueForRetention = (value: DraftOpenAIResponsesRetention | undefined): RetentionComboboxValue => {
  if (value === undefined) return 'inherit';
  if (value === 'invalid') return 'invalid';
  if (value === 0) return 'off';
  return value;
};

function OverridableOpenAIResponsesRetentionCard({
  disabled,
  onChange,
  parent,
  savedEffectiveSeconds,
  scope,
  value,
}: {
  disabled: boolean;
  onChange: (next: DraftOpenAIResponsesRetention | undefined) => void;
  parent: ResolvedSettingValue<number>;
  savedEffectiveSeconds: number | null;
  scope: ClientSettingsOverrideScope;
  value: DraftOpenAIResponsesRetention | undefined;
}) {
  const { t } = useTranslation();
  const formatRetentionSeconds = useFormatRetentionSeconds();
  const dangerText = useDangerTextClass();
  const errorId = useId();

  const inheritedValueLabel = parent.value === 0 ? t('ui.off') : formatRetentionSeconds(parent.value);
  const inheritLabel = formatInheritedLabel(inheritedValueLabel, parent.source, t);

  const parseRetentionInput = (next: RetentionComboboxValue): DraftOpenAIResponsesRetention | undefined => {
    if (next === 'inherit') return undefined;
    if (next === 'off') return 0;
    if (next === 'invalid') return 'invalid';
    return isOpenAIResponsesRetentionSeconds(next) ? next : 'invalid';
  };

  const invalid = value === 'invalid';
  const nextEffectiveSeconds = value === 'invalid' ? 'invalid' : value ?? parent.value;
  const warningMessage = savedEffectiveSeconds !== null
    && savedEffectiveSeconds > 0
    && nextEffectiveSeconds !== 'invalid'
    ? nextEffectiveSeconds === 0
      ? t(`settings.client.openaiResponsesRetention.warnings.${scope}.disable`)
      : nextEffectiveSeconds < savedEffectiveSeconds
        ? t(`settings.client.openaiResponsesRetention.warnings.${scope}.shrink`)
        : null
    : null;

  return (
    <>
      <SettingsCard
        action={<RetentionCombobox
          ariaDescribedBy={invalid ? errorId : undefined}
          defaultUnit="d"
          disabled={disabled}
          inheritLabel={inheritLabel}
          invalid={invalid}
          label={t('settings.client.openaiResponsesRetention.title')}
          offLabel={t('settings.client.openaiResponsesRetention.offPersist')}
          onChange={raw => onChange(parseRetentionInput(raw))}
          presets={OPENAI_RESPONSES_RETENTION_PRESETS}
          value={comboboxValueForRetention(value)}
        />}
        description={t('settings.client.openaiResponsesRetention.description')}
        header={t('settings.client.openaiResponsesRetention.title')}
        icon={<Database24Regular />}
      />
      {invalid && <Text className={dangerText} id={errorId} role="alert" size={200}>{t('ui.retention.invalid')}</Text>}
      {warningMessage !== null && <OutcomeMessageBar intent="warning">{warningMessage}</OutcomeMessageBar>}
    </>
  );
}

export function ClientSettingsCards({
  codexPreview,
  disabled,
  onChange,
  parent,
  savedEffectiveOpenAIResponsesRetentionSeconds,
  scope,
  value,
}: {
  codexPreview?: CodexModelsPreview | undefined;
  disabled: boolean;
  onChange: (next: ClientSettingsDraft) => void;
  parent: ResolvedClientSettings;
  savedEffectiveOpenAIResponsesRetentionSeconds: number | null;
  scope: ClientSettingsOverrideScope;
  value: ClientSettingsDraft;
}) {
  const { t } = useTranslation();
  const protocolLabel = useCallback(
    (protocol: StreamingHttpProtocol) => t(`settings.client.protocols.${protocol}`),
    [t],
  );

  return (
    <div className={TIGHT_STACK_CLASS}>
      <OverridableBooleanCard
        description={t('settings.client.randomizeUpstreams.description')}
        disabled={disabled}
        header={t('settings.client.randomizeUpstreams.title')}
        icon={<ArrowShuffle24Regular />}
        onChange={next => {
          const { randomizeUpstreams: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, randomizeUpstreams: next });
        }}
        parent={parent.randomizeUpstreams}
        value={value.randomizeUpstreams}
      />

      <OverridableOpenAIResponsesRetentionCard
        disabled={disabled}
        onChange={next => {
          const { openaiResponsesRetentionSeconds: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, openaiResponsesRetentionSeconds: next });
        }}
        parent={parent.openaiResponsesRetentionSeconds}
        savedEffectiveSeconds={savedEffectiveOpenAIResponsesRetentionSeconds}
        scope={scope}
        value={value.openaiResponsesRetentionSeconds}
      />

      <ProtocolOverridableBooleanCard
        description={t('settings.client.earlyStreamResponse.description')}
        disabled={disabled}
        header={t('settings.client.earlyStreamResponse.title')}
        icon={<Flash24Regular />}
        onChange={next => {
          const { earlyStreamResponse: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, earlyStreamResponse: next });
        }}
        parent={parent.earlyStreamResponse}
        protocolLabel={protocolLabel}
        protocols={STREAMING_HTTP_PROTOCOLS}
        value={value.earlyStreamResponse}
      />

      <OverridableSelectCard<StreamItemSerialization>
        description={t('settings.client.streamItemSerialization.description')}
        disabled={disabled}
        header={t('settings.client.streamItemSerialization.title')}
        icon={<ArrowSortDownLines24Regular />}
        labels={{
          auto: t('settings.client.streamItemSerialization.options.auto'),
          always: t('settings.client.streamItemSerialization.options.always'),
        }}
        onChange={next => {
          const { streamItemSerialization: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, streamItemSerialization: next });
        }}
        options={STREAM_ITEM_SERIALIZATION_VALUES}
        parent={parent.streamItemSerialization}
        value={value.streamItemSerialization}
      />

      <OverridableBooleanCard
        description={t('settings.client.openaiResponsesPingKeepAlive.description')}
        disabled={disabled}
        header={t('settings.client.openaiResponsesPingKeepAlive.title')}
        icon={<Pulse24Regular />}
        onChange={next => {
          const { openaiResponsesPingKeepAlive: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, openaiResponsesPingKeepAlive: next });
        }}
        parent={parent.openaiResponsesPingKeepAlive}
        value={value.openaiResponsesPingKeepAlive}
      />

      <OverridableSelectCard<AnthropicMessagesCacheTtl>
        description={t('settings.client.anthropicMessagesCacheTtl.description')}
        disabled={disabled}
        header={t('settings.client.anthropicMessagesCacheTtl.title')}
        icon={<Timer24Regular />}
        labels={{
          off: t('ui.off'),
          '5m': t('settings.client.anthropicMessagesCacheTtl.options.5m'),
          '1h': t('settings.client.anthropicMessagesCacheTtl.options.1h'),
        }}
        onChange={next => {
          const { anthropicMessagesCacheTtl: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, anthropicMessagesCacheTtl: next });
        }}
        options={ANTHROPIC_MESSAGES_CACHE_TTL_VALUES}
        parent={parent.anthropicMessagesCacheTtl}
        value={value.anthropicMessagesCacheTtl}
      />

      <CodexAutoApprovalCard
        disabled={disabled}
        onChange={next => {
          const { codexAutoApprovalModels: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, codexAutoApprovalModels: next });
        }}
        parent={parent.codexAutoApprovalModels}
        preview={codexPreview}
        value={value.codexAutoApprovalModels}
      />
    </div>
  );
}
