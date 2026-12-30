import {
  ArrowShuffle24Regular,
  ArrowSortDownLines24Regular,
  ArrowSync24Regular,
  BrainCircuit24Regular,
  Code24Regular,
  Database24Regular,
  Flash24Regular,
  Pulse24Regular,
  ShieldCheckmark24Regular,
  ShieldTask24Regular,
  Timer24Regular,
} from '@fluentui/react-icons';
import { useCallback, useId, useMemo } from 'react';

import type { ApiResult } from '../../api/client';
import type { ControlPlaneModel } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { ChatCompletionsClientPresetLink } from './chat-completions-presets';
import type { ClientSettingsDraft, DraftOpenAIResponsesRetention } from './draft';
import {
  ModelPatternListCard,
  type ModelPatternPreview,
} from './model-pattern-list-card';
import {
  formatInheritedLabel,
  OverridableBooleanCard,
  OverridableSelectCard,
  ProtocolOverridableBooleanCard,
} from './overridable-controls';
import {
  ANTHROPIC_MESSAGES_CACHE_TTL_VALUES,
  DEFAULT_CODEX_AUTO_APPROVAL_PATTERN,
  isOpenAIResponsesRetentionSeconds,
  OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES,
  OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAM_ITEM_SERIALIZATION_VALUES,
  STREAMING_HTTP_PROTOCOLS,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrideScope,
  type OpenAIChatCompletionsReasoningTextField,
  type OpenAIChatCompletionsRoundTripSidecar,
  type ResolvedClientSettings,
  type ResolvedSettingValue,
  type StreamItemSerialization,
  type StreamingHttpProtocol,
} from '@floway-dev/gateway-contracts';
import { modelSupportsDecision, modelSupportsTextChat } from '@floway-dev/upstream-shared';
import {
  OutcomeMessageBar,
  RetentionCombobox,
  SectionHeader,
  SETTINGS_SECTION_HEADER_CLASS,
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

export type ModelCatalogPreview =
  | { readonly status: 'ready'; readonly models: readonly ControlPlaneModel[] }
  | { readonly status: 'error'; readonly message: string };

export const modelCatalogPreviewFromResult = (
  result: ApiResult<{ data: readonly ControlPlaneModel[] }>,
): ModelCatalogPreview =>
  result.error
    ? { status: 'error', message: result.error.message }
    : { status: 'ready', models: result.data.data };

const eligibleAnthropicMessagesSafeguardsModelIds = (
  models: readonly ControlPlaneModel[],
): readonly string[] =>
  models
    .filter(model => modelSupportsDecision(model) || modelSupportsTextChat(model))
    .map(model => model.id);

const eligibleCodexAutoApprovalModelIds = (
  models: readonly ControlPlaneModel[],
): readonly string[] =>
  models
    .filter(model => modelSupportsTextChat(model) && model.unlisted !== true)
    .map(model => model.id);

const projectModelsPreview = (
  modelsPreview: ModelCatalogPreview | undefined,
  selectModelIds: (models: readonly ControlPlaneModel[]) => readonly string[],
): ModelPatternPreview | undefined => {
  if (modelsPreview === undefined) return undefined;
  if (modelsPreview.status === 'error') return modelsPreview;
  return { status: 'ready', modelIds: selectModelIds(modelsPreview.models) };
};

export function ClientSettingsCards({
  disabled,
  modelsPreview,
  onChange,
  parent,
  savedEffectiveOpenAIResponsesRetentionSeconds,
  scope,
  value,
}: {
  disabled: boolean;
  modelsPreview?: ModelCatalogPreview | undefined;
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
  const safeguardsPreview = useMemo(
    () => projectModelsPreview(modelsPreview, eligibleAnthropicMessagesSafeguardsModelIds),
    [modelsPreview],
  );
  const codexPreview = useMemo(
    () => projectModelsPreview(modelsPreview, eligibleCodexAutoApprovalModelIds),
    [modelsPreview],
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

      <ModelPatternListCard
        defaultSeed=""
        description={t('settings.client.anthropicMessagesSafeguards.description')}
        disabled={disabled}
        emptyLabel={t('settings.client.anthropicMessagesSafeguards.off')}
        header={t('settings.client.anthropicMessagesSafeguards.title')}
        icon={<ShieldTask24Regular />}
        inheritedEmptyLabel={t('ui.off')}
        matchMode="all"
        noMatchLabel={t('settings.client.anthropicMessagesSafeguards.noMatch')}
        onChange={next => {
          const { anthropicMessagesSafeguardsModels: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, anthropicMessagesSafeguardsModels: next });
        }}
        parent={parent.anthropicMessagesSafeguardsModels}
        patternPlaceholder="claude-haiku-.*"
        preview={safeguardsPreview}
        rulesHint={t('settings.client.anthropicMessagesSafeguards.rulesHint')}
        value={value.anthropicMessagesSafeguardsModels}
      />

      <ModelPatternListCard
        defaultSeed={DEFAULT_CODEX_AUTO_APPROVAL_PATTERN}
        description={t('settings.client.codexAutoApproval.description')}
        disabled={disabled}
        emptyLabel={t('settings.client.codexAutoApproval.auto')}
        header={t('settings.client.codexAutoApproval.title')}
        icon={<ShieldCheckmark24Regular />}
        matchMode="first"
        onChange={next => {
          const { codexAutoApprovalModels: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, codexAutoApprovalModels: next });
        }}
        parent={parent.codexAutoApprovalModels}
        patternPlaceholder="gpt-.*-luna"
        preview={codexPreview}
        rulesHint={t('settings.client.codexAutoApproval.rulesHint')}
        value={value.codexAutoApprovalModels}
      />

      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader
          actions={
            <ChatCompletionsClientPresetLink
              disabled={disabled}
              onChange={onChange}
              parent={parent}
              value={value}
            />
          }
          level={4}
          title={t('settings.client.protocols.openaiChatCompletions')}
        />
      </div>

      <OverridableSelectCard<OpenAIChatCompletionsReasoningTextField>
        description={t('settings.client.openaiChatCompletionsReasoningTextField.description')}
        disabled={disabled}
        header={t('settings.client.openaiChatCompletionsReasoningTextField.title')}
        icon={<BrainCircuit24Regular />}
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

      <OverridableSelectCard<OpenAIChatCompletionsRoundTripSidecar>
        description={t('settings.client.openaiChatCompletionsRoundTripSidecar.description')}
        disabled={disabled}
        header={t('settings.client.openaiChatCompletionsRoundTripSidecar.title')}
        icon={<Code24Regular />}
        labels={{
          reasoning_details: 'reasoning_details',
          reasoning_opaque: 'reasoning_opaque',
          thinking_blocks: 'thinking_blocks',
          off: t('settings.client.openaiChatCompletionsRoundTripSidecar.options.off'),
        }}
        onChange={next => {
          const { openaiChatCompletionsRoundTripSidecar: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, openaiChatCompletionsRoundTripSidecar: next });
        }}
        options={OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES}
        parent={parent.openaiChatCompletionsRoundTripSidecar}
        value={value.openaiChatCompletionsRoundTripSidecar}
      />

      <OverridableBooleanCard
        description={t('settings.client.openaiChatCompletionsNormalizeSameProtocolReasoning.description')}
        disabled={disabled}
        header={t('settings.client.openaiChatCompletionsNormalizeSameProtocolReasoning.title')}
        icon={<ArrowSync24Regular />}
        onChange={next => {
          const { openaiChatCompletionsNormalizeSameProtocolReasoning: _prev, ...rest } = value;
          onChange(next === undefined ? rest : { ...rest, openaiChatCompletionsNormalizeSameProtocolReasoning: next });
        }}
        parent={parent.openaiChatCompletionsNormalizeSameProtocolReasoning}
        value={value.openaiChatCompletionsNormalizeSameProtocolReasoning}
      />
    </div>
  );
}
