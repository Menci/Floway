import { ArrowShuffle24Regular, Database24Regular, Flash24Regular, Pulse24Regular, Timer24Regular } from '@fluentui/react-icons';
import { useCallback, useId } from 'react';

import { CodexAutoApprovalCard } from './codex-auto-approval-card';
import type { CodexModelsPreviewState } from './codex-preview';
import type { ClientSettingsDraft, DraftOpenAIResponsesRetention } from './draft';
import {
  formatInheritedLabel,
  OverridableBooleanCard,
  OverridableSelectCard,
  ProtocolOverridableBooleanCard,
} from './overridable-controls';
import { fluentComponents } from '../../fluent';
import { useTranslation } from '../../i18n/translation';
import { useDangerTextClass } from '../ui/danger';
import { TIGHT_STACK_CLASS } from '../ui/layout';
import { OutcomeMessageBar } from '../ui/outcome-message-bar';
import { RetentionCombobox, type RetentionComboboxValue } from '../ui/retention-combobox';
import { durationPartsForSeconds, type FormatDuration, type MaskedRetentionValue } from '../ui/retention-mask';
import { SettingsCard } from '../ui/settings-card';
import {
  OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  OPENAI_RESPONSES_RETENTION_MIN_SECONDS,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAMING_HTTP_PROTOCOLS,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrideScope,
  type ResolvedClientSettings,
  type ResolvedSettingValue,
  type StreamingHttpProtocol,
} from '@floway-dev/protocols/browser';

const { Text } = fluentComponents;

const UNIT_KEYS = {
  s: 'apiKeys.retention.units.second',
  m: 'apiKeys.retention.units.minute',
  h: 'apiKeys.retention.units.hour',
  d: 'apiKeys.retention.units.day',
} as const;

const OPENAI_RESPONSES_RETENTION_PRESETS = [
  { seconds: 7 * OPENAI_RESPONSES_RETENTION_STEP_SECONDS },
  { seconds: 30 * OPENAI_RESPONSES_RETENTION_STEP_SECONDS },
] as const;

const comboboxValueForRetention = (value: DraftOpenAIResponsesRetention): RetentionComboboxValue => {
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
  onChange: (next: DraftOpenAIResponsesRetention) => void;
  parent: ResolvedSettingValue<number>;
  savedEffectiveSeconds: number | null;
  scope: ClientSettingsOverrideScope;
  value: DraftOpenAIResponsesRetention;
}) {
  const { t } = useTranslation();
  const dangerText = useDangerTextClass();
  const errorId = useId();
  const formatDuration = useCallback<FormatDuration>((draft, unit) => {
    const count = /^\d+$/.test(draft) ? Number(draft) : 2;
    return `${draft} ${t(UNIT_KEYS[unit], { count })}`;
  }, [t]);
  const formatSeconds = useCallback((seconds: number) => {
    const { draft, unit } = durationPartsForSeconds(seconds);
    return formatDuration(draft, unit);
  }, [formatDuration]);

  const inheritedValueLabel = parent.value === 0 ? t('common.off') : formatSeconds(parent.value);
  const inheritLabel = formatInheritedLabel(inheritedValueLabel, parent.source, t);

  const parseRetentionInput = (masked: MaskedRetentionValue, displayValue: string): DraftOpenAIResponsesRetention => {
    if (masked === 'off') return 0;
    if (masked === null && displayValue === '') return undefined;
    if (
      masked === null
      || masked < OPENAI_RESPONSES_RETENTION_MIN_SECONDS
      || masked > OPENAI_RESPONSES_RETENTION_MAX_SECONDS
      || masked % OPENAI_RESPONSES_RETENTION_STEP_SECONDS !== 0
    ) {
      return 'invalid';
    }
    return masked;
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
          formatDuration={formatDuration}
          formatSeconds={formatSeconds}
          inheritLabel={inheritLabel}
          invalid={invalid}
          label={t('settings.client.openaiResponsesRetention.title')}
          offLabel={t('apiKeys.retention.offPersist')}
          onChange={(masked, displayValue) => {
            const next = parseRetentionInput(masked, displayValue);
            onChange(next);
            return comboboxValueForRetention(next);
          }}
          placeholder={inheritLabel}
          presets={OPENAI_RESPONSES_RETENTION_PRESETS}
          value={comboboxValueForRetention(value)}
        />}
        description={t('settings.client.openaiResponsesRetention.description')}
        header={t('settings.client.openaiResponsesRetention.title')}
        icon={<Database24Regular />}
      />
      {invalid && <Text className={dangerText} id={errorId} role="alert" size={200}>{t('apiKeys.retention.invalid')}</Text>}
      {warningMessage !== null && <OutcomeMessageBar intent="warning">{warningMessage}</OutcomeMessageBar>}
    </>
  );
}

export function ClientSettingsCards({
  codexPreview,
  disabled = false,
  onChange,
  parent,
  savedEffectiveOpenAIResponsesRetentionSeconds = null,
  scope,
  value,
}: {
  codexPreview?: CodexModelsPreviewState | undefined;
  disabled?: boolean | undefined;
  onChange: (next: ClientSettingsDraft) => void;
  parent: ResolvedClientSettings;
  savedEffectiveOpenAIResponsesRetentionSeconds?: number | null | undefined;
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
        onChange={next => {
          const { anthropicMessagesCacheTtl: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, anthropicMessagesCacheTtl: next });
        }}
        options={[
          { value: 'off', label: t('common.off') },
          { value: '5m', label: t('settings.client.anthropicMessagesCacheTtl.options.5m') },
          { value: '1h', label: t('settings.client.anthropicMessagesCacheTtl.options.1h') },
        ]}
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
