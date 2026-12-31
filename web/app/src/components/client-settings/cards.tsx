import {
  ArrowShuffle24Regular,
  ArrowSortDownLines24Regular,
  BrainCircuit24Regular,
  Database24Regular,
  Flash24Regular,
  Pulse24Regular,
  ShieldCheckmark24Regular,
  ShieldTask24Regular,
  Timer24Regular,
} from '@fluentui/react-icons';
import { useId, useMemo, useState } from 'react';

import type { ApiResult } from '../../api/client';
import type { ControlPlaneModel } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import {
  ChoiceDropdown,
  formatInheritedLabel,
  INHERIT_CHOICE,
  OverridableBooleanDropdown,
  OverridableSelectDropdown,
} from './controls';
import type { ClientSettingsDraft, DraftOpenAIResponsesRetention } from './draft';
import { ModelPatternListCard, type ModelPatternPreview } from './model-pattern-list-card';
import {
  ANTHROPIC_MESSAGES_CACHE_TTL_VALUES,
  CLIENT_SETTINGS_OVERRIDE_SCOPES,
  DEFAULT_CODEX_AUTO_APPROVAL_PATTERN,
  isOpenAIResponsesRetentionSeconds,
  OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES,
  OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES,
  OPENAI_RESPONSES_RETENTION_STEP_SECONDS,
  STREAM_ITEM_SERIALIZATION_VALUES,
  STREAMING_HTTP_PROTOCOLS,
  type AnthropicMessagesCacheTtl,
  type ClientSettingsOverrideScope,
  type ClientSettingsOverrides,
  type ClientSettingsScope,
  type EarlyStreamResponseOverride,
  type OpenAIChatCompletionsReasoningTextField,
  type OpenAIChatCompletionsRoundTripSidecar,
  type ResolvedClientSettings,
  type ResolvedProtocolOverridable,
  type ResolvedSettingValue,
  type StreamItemSerialization,
  type StreamingHttpProtocol,
} from '@floway-dev/gateway-contracts';
import { modelSupportsDecision, modelSupportsTextChat } from '@floway-dev/upstream-shared';
import {
  OutcomeMessageBar,
  RetentionCombobox,
  SettingsCard,
  SettingsExpander,
  SettingsExpanderItem,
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

const parseRetentionInput = (next: RetentionComboboxValue): DraftOpenAIResponsesRetention | undefined => {
  if (next === 'inherit') return undefined;
  if (next === 'off') return 0;
  if (next === 'invalid') return 'invalid';
  return isOpenAIResponsesRetentionSeconds(next) ? next : 'invalid';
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

  const inheritLabel = formatInheritedLabel(
    parent.value === 0 ? t('ui.off') : formatRetentionSeconds(parent.value),
    parent.source,
    t,
  );

  const invalid = value === 'invalid';
  const nextEffectiveSeconds = invalid ? 'invalid' : value ?? parent.value;
  const warningMessage = savedEffectiveSeconds !== null && savedEffectiveSeconds > 0 && nextEffectiveSeconds !== 'invalid'
    ? nextEffectiveSeconds === 0
      ? t(`settings.client.openaiResponsesRetention.warnings.${scope}.disable`)
      : nextEffectiveSeconds < savedEffectiveSeconds
        ? t(`settings.client.openaiResponsesRetention.warnings.${scope}.shrink`)
        : null
    : null;

  const comboboxValue: RetentionComboboxValue = value === undefined ? 'inherit' : value === 0 ? 'off' : value;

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
          value={comboboxValue}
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

type ProtocolTopChoice = 'inherit' | 'on' | 'off' | 'per-protocol';

function EarlyStreamResponseCard({
  disabled,
  onChange,
  parent,
  value,
}: {
  disabled: boolean;
  onChange: (next: EarlyStreamResponseOverride | undefined) => void;
  parent: ResolvedProtocolOverridable<boolean, StreamingHttpProtocol>;
  value: EarlyStreamResponseOverride | undefined;
}) {
  const { t } = useTranslation();
  const [explicitPerProtocol, setExplicitPerProtocol] = useState(() => value?.mode === 'per-protocol');
  if (value?.mode !== 'per-protocol' && explicitPerProtocol) {
    setExplicitPerProtocol(false);
  }

  const header = t('settings.client.earlyStreamResponse.title');
  const topChoice: ProtocolTopChoice = value === undefined
    ? 'inherit'
    : value.mode === 'per-protocol'
      ? 'per-protocol'
      : (value.value ? 'on' : 'off');
  const inheritTopLabel = formatInheritedLabel(
    parent.mode === 'per-protocol' ? t('settings.client.perProtocol') : t(parent.value ? 'ui.on' : 'ui.off'),
    parent.source,
    t,
  );
  const expandable = value?.mode === 'per-protocol' || (value === undefined && parent.mode === 'per-protocol');

  const handleTopSelect = (selected: ProtocolTopChoice) => {
    if (selected === 'per-protocol') {
      setExplicitPerProtocol(true);
      onChange({ mode: 'per-protocol', protocols: value?.mode === 'per-protocol' ? { ...value.protocols } : {} });
      return;
    }
    setExplicitPerProtocol(false);
    onChange(selected === 'inherit' ? undefined : { mode: 'all', value: selected === 'on' });
  };

  const handleProtocolChange = (protocol: StreamingHttpProtocol, nextValue: boolean | undefined) => {
    const protocols: Partial<Record<StreamingHttpProtocol, boolean>> =
      value?.mode === 'per-protocol' ? { ...value.protocols } : {};
    if (nextValue === undefined) delete protocols[protocol];
    else protocols[protocol] = nextValue;
    if (!explicitPerProtocol && parent.mode === 'per-protocol' && Object.keys(protocols).length === 0) {
      onChange(undefined);
      return;
    }
    onChange({ mode: 'per-protocol', protocols });
  };

  return (
    <SettingsExpander
      action={(
        <ChoiceDropdown<ProtocolTopChoice>
          disabled={disabled}
          label={header}
          onSelect={handleTopSelect}
          options={[
            { value: 'inherit', label: inheritTopLabel },
            { value: 'on', label: t('ui.on') },
            { value: 'off', label: t('ui.off') },
            { value: 'per-protocol', label: t('settings.client.perProtocol') },
          ]}
          value={topChoice}
        />
      )}
      contentFlush
      description={t('settings.client.earlyStreamResponse.description')}
      expandable={expandable}
      header={header}
      icon={<Flash24Regular />}
      revealOn={value?.mode === 'per-protocol'}
    >
      {expandable
        ? STREAMING_HTTP_PROTOCOLS.map(protocol => {
            const rowLabel = t(`settings.client.protocols.${protocol}`);
            return (
              <SettingsExpanderItem
                key={protocol}
                action={(
                  <OverridableBooleanDropdown
                    disabled={disabled}
                    label={`${header}: ${rowLabel}`}
                    onChange={nextValue => handleProtocolChange(protocol, nextValue)}
                    parent={parent.byProtocol[protocol]}
                    value={value?.mode === 'per-protocol' ? value.protocols[protocol] : undefined}
                  />
                )}
                header={rowLabel}
              />
            );
          })
        : null}
    </SettingsExpander>
  );
}

const REASONING_KEYS = [
  'openaiChatCompletionsReasoningTextField',
  'openaiChatCompletionsRoundTripSidecar',
  'openaiChatCompletionsNormalizeSameProtocolReasoning',
] as const;

type ReasoningKey = (typeof REASONING_KEYS)[number];
type ReasoningPresetValues = Required<Pick<ClientSettingsOverrides, ReasoningKey>>;
const REASONING_PRESET_IDS = ['openrouter', 'deepseek', 'copilot', 'plain'] as const;
type ReasoningPresetId = (typeof REASONING_PRESET_IDS)[number];
type ReasoningHeaderChoice = typeof INHERIT_CHOICE | ReasoningPresetId | 'custom';

const REASONING_PRESETS: Readonly<Record<ReasoningPresetId, Readonly<ReasoningPresetValues>>> = {
  openrouter: {
    openaiChatCompletionsReasoningTextField: 'reasoning_text',
    openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
    openaiChatCompletionsNormalizeSameProtocolReasoning: false,
  },
  deepseek: {
    openaiChatCompletionsReasoningTextField: 'reasoning_content',
    openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
    openaiChatCompletionsNormalizeSameProtocolReasoning: true,
  },
  copilot: {
    openaiChatCompletionsReasoningTextField: 'reasoning_text',
    openaiChatCompletionsRoundTripSidecar: 'reasoning_opaque',
    openaiChatCompletionsNormalizeSameProtocolReasoning: true,
  },
  plain: {
    openaiChatCompletionsReasoningTextField: 'reasoning',
    openaiChatCompletionsRoundTripSidecar: 'off',
    openaiChatCompletionsNormalizeSameProtocolReasoning: false,
  },
};

const matchReasoningPreset = (
  read: (key: ReasoningKey) => unknown,
): ReasoningPresetId | null =>
  REASONING_PRESET_IDS.find(id => REASONING_KEYS.every(key => read(key) === REASONING_PRESETS[id][key])) ?? null;

function OpenAIChatCompletionsReasoningCard({
  disabled,
  onChange,
  parent,
  patch,
  value,
}: {
  disabled: boolean;
  onChange: (next: ClientSettingsDraft) => void;
  parent: ResolvedClientSettings;
  patch: <K extends keyof ClientSettingsDraft>(key: K) => (next: ClientSettingsDraft[K]) => void;
  value: ClientSettingsDraft;
}) {
  const { t } = useTranslation();
  const [explicitCustom, setExplicitCustom] = useState(false);

  const hasLocalOverride = REASONING_KEYS.some(key => value[key] !== undefined);
  const parentPreset = matchReasoningPreset(key => parent[key].value);
  const effectivePreset = matchReasoningPreset(key => value[key] ?? parent[key].value);

  let highestSource: ClientSettingsScope = 'default';
  for (const key of REASONING_KEYS) {
    const source = parent[key].source;
    if (
      CLIENT_SETTINGS_OVERRIDE_SCOPES.indexOf(source as ClientSettingsOverrideScope)
      > CLIENT_SETTINGS_OVERRIDE_SCOPES.indexOf(highestSource as ClientSettingsOverrideScope)
    ) {
      highestSource = source;
    }
  }

  const customLabel = t('settings.client.openaiChatCompletionsReasoning.custom');
  const inheritLabel = formatInheritedLabel(
    parentPreset === null ? customLabel : t(`settings.client.openaiChatCompletionsReasoning.presets.${parentPreset}`),
    highestSource,
    t,
  );
  const headerChoice: ReasoningHeaderChoice = hasLocalOverride
    ? (explicitCustom || effectivePreset === null ? 'custom' : effectivePreset)
    : (explicitCustom ? 'custom' : INHERIT_CHOICE);
  const headerTitle = t('settings.client.openaiChatCompletionsReasoning.title');

  const handleHeaderSelect = (selected: ReasoningHeaderChoice) => {
    if (selected === INHERIT_CHOICE) {
      setExplicitCustom(false);
      const next: Record<string, unknown> = { ...value };
      for (const key of REASONING_KEYS) delete next[key];
      onChange(next as ClientSettingsDraft);
      return;
    }
    if (selected === 'custom') {
      setExplicitCustom(true);
      return;
    }
    setExplicitCustom(false);
    onChange({ ...value, ...REASONING_PRESETS[selected] });
  };

  return (
    <SettingsExpander
      action={(
        <ChoiceDropdown<ReasoningHeaderChoice>
          disabled={disabled}
          label={headerTitle}
          onSelect={handleHeaderSelect}
          options={[
            { value: INHERIT_CHOICE, label: inheritLabel },
            ...REASONING_PRESET_IDS.map(id => ({
              value: id,
              label: t(`settings.client.openaiChatCompletionsReasoning.presets.${id}`),
            })),
            { value: 'custom', label: customLabel },
          ]}
          value={headerChoice}
        />
      )}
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
            onChange={patch('openaiChatCompletionsReasoningTextField')}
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
            labels={{ off: t('settings.client.openaiChatCompletionsReasoning.roundTripSidecar.options.off') }}
            onChange={patch('openaiChatCompletionsRoundTripSidecar')}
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
          <OverridableBooleanDropdown
            disabled={disabled}
            label={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title')}
            onChange={patch('openaiChatCompletionsNormalizeSameProtocolReasoning')}
            parent={parent.openaiChatCompletionsNormalizeSameProtocolReasoning}
            value={value.openaiChatCompletionsNormalizeSameProtocolReasoning}
          />
        )}
        description={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.description')}
        header={t('settings.client.openaiChatCompletionsReasoning.normalizeSameProtocol.title')}
      />
    </SettingsExpander>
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

const projectModelsPreview = (
  modelsPreview: ModelCatalogPreview | undefined,
  predicate: (model: ControlPlaneModel) => boolean,
): ModelPatternPreview | undefined => {
  if (modelsPreview === undefined) return undefined;
  if (modelsPreview.status === 'error') return modelsPreview;
  return { status: 'ready', modelIds: modelsPreview.models.filter(predicate).map(model => model.id) };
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
  const safeguardsPreview = useMemo(
    () => projectModelsPreview(modelsPreview, model => modelSupportsDecision(model) || modelSupportsTextChat(model)),
    [modelsPreview],
  );
  const codexPreview = useMemo(
    () => projectModelsPreview(modelsPreview, model => modelSupportsTextChat(model) && model.unlisted !== true),
    [modelsPreview],
  );

  const patch = <K extends keyof ClientSettingsDraft>(key: K) => (next: ClientSettingsDraft[K]) => {
    const copy = { ...value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    onChange(copy);
  };

  return (
    <div className={TIGHT_STACK_CLASS}>
      <SettingsCard
        action={(
          <OverridableBooleanDropdown
            disabled={disabled}
            label={t('settings.client.randomizeUpstreams.title')}
            onChange={patch('randomizeUpstreams')}
            parent={parent.randomizeUpstreams}
            value={value.randomizeUpstreams}
          />
        )}
        description={t('settings.client.randomizeUpstreams.description')}
        header={t('settings.client.randomizeUpstreams.title')}
        icon={<ArrowShuffle24Regular />}
      />

      <OverridableOpenAIResponsesRetentionCard
        disabled={disabled}
        onChange={patch('openaiResponsesRetentionSeconds')}
        parent={parent.openaiResponsesRetentionSeconds}
        savedEffectiveSeconds={savedEffectiveOpenAIResponsesRetentionSeconds}
        scope={scope}
        value={value.openaiResponsesRetentionSeconds}
      />

      <EarlyStreamResponseCard
        disabled={disabled}
        onChange={patch('earlyStreamResponse')}
        parent={parent.earlyStreamResponse}
        value={value.earlyStreamResponse}
      />

      <SettingsCard
        action={(
          <OverridableSelectDropdown<StreamItemSerialization>
            disabled={disabled}
            label={t('settings.client.streamItemSerialization.title')}
            labels={{
              auto: t('settings.client.streamItemSerialization.options.auto'),
              always: t('settings.client.streamItemSerialization.options.always'),
            }}
            onChange={patch('streamItemSerialization')}
            options={STREAM_ITEM_SERIALIZATION_VALUES}
            parent={parent.streamItemSerialization}
            value={value.streamItemSerialization}
          />
        )}
        description={t('settings.client.streamItemSerialization.description')}
        header={t('settings.client.streamItemSerialization.title')}
        icon={<ArrowSortDownLines24Regular />}
      />

      <SettingsCard
        action={(
          <OverridableBooleanDropdown
            disabled={disabled}
            label={t('settings.client.openaiResponsesPingKeepAlive.title')}
            onChange={patch('openaiResponsesPingKeepAlive')}
            parent={parent.openaiResponsesPingKeepAlive}
            value={value.openaiResponsesPingKeepAlive}
          />
        )}
        description={t('settings.client.openaiResponsesPingKeepAlive.description')}
        header={t('settings.client.openaiResponsesPingKeepAlive.title')}
        icon={<Pulse24Regular />}
      />

      <SettingsCard
        action={(
          <OverridableSelectDropdown<AnthropicMessagesCacheTtl>
            disabled={disabled}
            label={t('settings.client.anthropicMessagesCacheTtl.title')}
            labels={{
              off: t('ui.off'),
              '5m': t('settings.client.anthropicMessagesCacheTtl.options.5m'),
              '1h': t('settings.client.anthropicMessagesCacheTtl.options.1h'),
            }}
            onChange={patch('anthropicMessagesCacheTtl')}
            options={ANTHROPIC_MESSAGES_CACHE_TTL_VALUES}
            parent={parent.anthropicMessagesCacheTtl}
            value={value.anthropicMessagesCacheTtl}
          />
        )}
        description={t('settings.client.anthropicMessagesCacheTtl.description')}
        header={t('settings.client.anthropicMessagesCacheTtl.title')}
        icon={<Timer24Regular />}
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
        onChange={patch('anthropicMessagesSafeguardsModels')}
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
        onChange={patch('codexAutoApprovalModels')}
        parent={parent.codexAutoApprovalModels}
        patternPlaceholder="gpt-.*-luna"
        preview={codexPreview}
        rulesHint={t('settings.client.codexAutoApproval.rulesHint')}
        value={value.codexAutoApprovalModels}
      />

      <OpenAIChatCompletionsReasoningCard
        disabled={disabled}
        onChange={onChange}
        parent={parent}
        patch={patch}
        value={value}
      />
    </div>
  );
}
