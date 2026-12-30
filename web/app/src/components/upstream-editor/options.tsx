import {
  ArrowMinimizeVertical24Regular,
  ArrowRouting24Regular,
  ArrowShuffle24Regular,
  Bot24Regular,
  BoxArrowUp24Regular,
  BoxDismiss24Regular,
  BracesVariable24Regular,
  BrainCircuit24Regular,
  Calculator24Regular,
  ChatSettings24Regular,
  Code24Regular,
  Database24Regular,
  GlobeSearch24Regular,
  ImageMultiple24Regular,
  ImageSparkle24Regular,
  KeyReset24Regular,
  Link24Regular,
  Merge24Regular,
  NumberSymbol24Regular,
  PeopleTeam24Regular,
  PersonSwap24Regular,
  PlugDisconnected24Regular,
  Receipt24Regular,
  SearchRegular,
  ShieldTask24Regular,
  Timer24Regular,
  WrenchScrewdriver24Regular,
} from '@fluentui/react-icons';
import { type ComponentType, type CSSProperties, Fragment, type ReactNode, useMemo, useState } from 'react';

import { type TFunction, useTranslation } from '../../i18n/translation';
import { BudgetToEffortExpander } from './options-budget';
import { ChatCompletionsPresetLink } from './options-presets';
import {
  computeOptionVisibility,
  isTargetProtocolOptionId,
  type ModelOptionProfile,
} from './options-visibility';
import {
  DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  describeOptionValueError,
  resolveUpstreamOptionsWithSource,
  UPSTREAM_OPTION_GROUPS,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type PresetOrStringOptionValue,
  type ResolvedUpstreamOptionValue,
  type UpstreamOptionDefaults,
  type UpstreamOptionGroupId,
  type UpstreamOptionId,
  type UpstreamOptionOverrides,
  type UpstreamOptionScope,
  type UpstreamOptionSpec,
  type UpstreamOptionValues,
} from '@floway-dev/upstream-shared';
import {
  Combobox,
  CONTROL_ROW_CLASS,
  Dropdown,
  EmptyState,
  Input,
  LISTBOX_POSITIONING,
  SectionHeader,
  SETTINGS_PAGE_CLASS,
  SETTINGS_SECTION_HEADER_CLASS,
  SettingsCard,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { Button, Field, InfoButton, makeStyles, Option, Text, ToggleButton } from '@floway-dev/web-winui';

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;
const INHERIT_OPTION_VALUE = '__inherit__';
const PRESET_OPTION_PREFIX = '__preset__:';
const SUGGESTION_OPTION_PREFIX = '__suggestion__:';
const PRESET_LABEL_STYLE = {
  '--floway-select-placeholder': 'var(--winui-text-fill-primary)',
} as CSSProperties;

type InheritedOptionSource = Exclude<UpstreamOptionScope, 'model'>;

export const formatInheritedOptionLabel = (
  valueLabel: string,
  source: InheritedOptionSource,
  t: TFunction,
): string => t('upstreams.editor.options.inheritedValue', {
  value: valueLabel,
  source: t(`upstreams.editor.options.sources.${source}`),
});

function OptionHeader({ details, label }: { details: string; label: string }) {
  const { t } = useTranslation();
  const paragraphs = details.split('\n');
  return (
    <span className="inline-flex items-center gap-1 min-w-0">
      <span className="min-w-0">{label}</span>
      <InfoButton
        aria-label={t('upstreams.editor.options.detailsAriaLabel', { option: label })}
        className="flex-none"
        info={{
          className: '!max-w-[380px]',
          children: (
            <div className="grid gap-1.5">
              {paragraphs.map((paragraph, index) => (
                <Text key={index} size={200}>
                  <InlineMarkdown>{paragraph}</InlineMarkdown>
                </Text>
              ))}
            </div>
          ),
        }}
      />
    </span>
  );
}

type BooleanChoice = typeof INHERIT_OPTION_VALUE | 'on' | 'off';

function OverridableBooleanControl({
  ariaLabel,
  inheritLabel,
  onChange,
  readOnly,
  value,
}: {
  ariaLabel: string;
  inheritLabel: string;
  onChange: (next: boolean | undefined) => void;
  readOnly: boolean;
  value: boolean | undefined;
}) {
  const { t } = useTranslation();
  const choice: BooleanChoice = value === undefined ? INHERIT_OPTION_VALUE : value ? 'on' : 'off';
  const labels: Record<BooleanChoice, string> = {
    [INHERIT_OPTION_VALUE]: inheritLabel,
    on: t('ui.on'),
    off: t('ui.off'),
  };

  return (
    <Dropdown
      aria-label={ariaLabel}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        const selected = data.optionValue as BooleanChoice;
        onChange(selected === INHERIT_OPTION_VALUE ? undefined : selected === 'on');
      }}
      positioning={DROPDOWN_POSITIONING}
      readOnly={readOnly}
      selectedOptions={[choice]}
      value={labels[choice]}
    >
      <Option text={labels[INHERIT_OPTION_VALUE]} value={INHERIT_OPTION_VALUE}>{labels[INHERIT_OPTION_VALUE]}</Option>
      <Option text={labels.on} value="on">{labels.on}</Option>
      <Option text={labels.off} value="off">{labels.off}</Option>
    </Dropdown>
  );
}

function OverridableEnumControl({
  ariaLabel,
  inheritLabel,
  onChange,
  options,
  readOnly,
  value,
}: {
  ariaLabel: string;
  inheritLabel: string;
  onChange: (next: string | undefined) => void;
  options: readonly { readonly value: string; readonly label: string }[];
  readOnly: boolean;
  value: string | undefined;
}) {
  const labelFor = (optionValue: string): string =>
    options.find(option => option.value === optionValue)?.label ?? optionValue;
  const selectedChoice = value ?? INHERIT_OPTION_VALUE;
  const selectedLabel = value === undefined ? inheritLabel : labelFor(value);

  return (
    <Dropdown
      aria-label={ariaLabel}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        onChange(data.optionValue === INHERIT_OPTION_VALUE ? undefined : data.optionValue);
      }}
      positioning={DROPDOWN_POSITIONING}
      readOnly={readOnly}
      selectedOptions={[selectedChoice]}
      value={selectedLabel}
    >
      <Option text={inheritLabel} value={INHERIT_OPTION_VALUE}>{inheritLabel}</Option>
      {options.map(option => (
        <Option key={option.value} text={option.label} value={option.value}>{option.label}</Option>
      ))}
    </Dropdown>
  );
}

const presetOrStringEquals = (
  a: PresetOrStringOptionValue | undefined,
  b: PresetOrStringOptionValue | undefined,
): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if ('preset' in a && 'preset' in b) return a.preset === b.preset;
  if ('value' in a && 'value' in b) return a.value === b.value;
  return false;
};

function OverridablePresetComboboxControl({
  ariaLabel,
  inheritLabel,
  onChange,
  presets,
  readOnly,
  spec,
  suggestions = [],
  value,
}: {
  ariaLabel: string;
  inheritLabel: string;
  onChange: (next: PresetOrStringOptionValue | undefined) => void;
  presets: readonly { readonly value: string; readonly label: string }[];
  readOnly: boolean;
  spec: Extract<UpstreamOptionSpec, { readonly kind: 'presetOrString' }>;
  suggestions?: readonly string[] | undefined;
  value: PresetOrStringOptionValue | undefined;
}) {
  const { t } = useTranslation();
  const uniqueSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of suggestions) {
      if (item.trim() === '' || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  }, [suggestions]);

  const isPreset = value !== undefined && 'preset' in value;
  const customFromProp = value !== undefined && 'value' in value ? value.value : '';
  const [syncedValue, setSyncedValue] = useState(value);
  const [draft, setDraft] = useState(customFromProp);
  if (!presetOrStringEquals(value, syncedValue)) {
    setSyncedValue(value);
    setDraft(customFromProp);
  }

  const showingCustomText = draft !== '';
  const invalid = showingCustomText && describeOptionValueError(spec, { value: draft }) !== null;
  const presetLabel = isPreset
    ? presets.find(preset => preset.value === value.preset)?.label ?? value.preset
    : undefined;
  const placeholder = showingCustomText ? undefined : (presetLabel ?? inheritLabel);
  const selectedOptions = showingCustomText
    ? uniqueSuggestions.includes(draft) ? [`${SUGGESTION_OPTION_PREFIX}${draft}`] : []
    : value === undefined
      ? [INHERIT_OPTION_VALUE]
      : isPreset
        ? [`${PRESET_OPTION_PREFIX}${value.preset}`]
        : [];

  const handleTextChange = (raw: string) => {
    if (readOnly) return;
    setDraft(raw);
    if (raw === '') {
      setSyncedValue(undefined);
      onChange(undefined);
      return;
    }
    if (describeOptionValueError(spec, { value: raw }) !== null) return;
    const next: PresetOrStringOptionValue = { value: raw.trim() };
    setSyncedValue(next);
    onChange(next);
  };

  return (
    <Field
      validationMessage={invalid ? t('upstreams.editor.options.invalidInput') : undefined}
      validationState={invalid ? 'error' : 'none'}
    >
      <Combobox
        aria-label={ariaLabel}
        autoComplete="off"
        className={showingCustomText ? 'font-mono' : undefined}
        freeform
        {...(spec.integerRange !== undefined ? { inputMode: 'numeric' as const } : {})}
        listWidth="content"
        onBlur={() => {
          if (draft === '' || describeOptionValueError(spec, { value: draft }) !== null) return;
          const trimmed = draft.trim();
          if (trimmed !== draft) setDraft(trimmed);
        }}
        onChange={event => handleTextChange(event.target.value)}
        onOptionSelect={(_, data) => {
          if (readOnly || data.optionValue === undefined) return;
          if (data.optionValue === INHERIT_OPTION_VALUE) {
            setDraft('');
            setSyncedValue(undefined);
            onChange(undefined);
            return;
          }
          if (data.optionValue.startsWith(PRESET_OPTION_PREFIX)) {
            const next: PresetOrStringOptionValue = { preset: data.optionValue.slice(PRESET_OPTION_PREFIX.length) };
            setDraft('');
            setSyncedValue(next);
            onChange(next);
            return;
          }
          if (data.optionValue.startsWith(SUGGESTION_OPTION_PREFIX)) {
            const suggestion = data.optionValue.slice(SUGGESTION_OPTION_PREFIX.length);
            const next: PresetOrStringOptionValue = { value: suggestion };
            setDraft(suggestion);
            setSyncedValue(next);
            onChange(next);
          }
        }}
        {...(placeholder === undefined ? {} : { placeholder })}
        positioning={DROPDOWN_POSITIONING}
        readOnly={readOnly}
        selectedOptions={selectedOptions}
        spellCheck={false}
        {...(showingCustomText ? {} : { style: PRESET_LABEL_STYLE })}
        value={draft}
      >
        <Option text={inheritLabel} value={INHERIT_OPTION_VALUE}>{inheritLabel}</Option>
        {presets.map(preset => (
          <Option
            key={preset.value}
            text={preset.label}
            value={`${PRESET_OPTION_PREFIX}${preset.value}`}
          >
            {preset.label}
          </Option>
        ))}
        {uniqueSuggestions.map(suggestion => (
          <Option
            key={suggestion}
            text={suggestion}
            value={`${SUGGESTION_OPTION_PREFIX}${suggestion}`}
          >
            <span className="font-mono">{suggestion}</span>
          </Option>
        ))}
      </Combobox>
    </Field>
  );
}

const INTEGER_PATTERN = /^-?\d+$/;
const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/;

const parseNumberDraft = (
  raw: string,
  spec: Extract<UpstreamOptionSpec, { readonly kind: 'number' }>,
): number => {
  const trimmed = raw.trim();
  if (trimmed === '') return Number.NaN;
  if (spec.integer === true) {
    const pattern = spec.min !== undefined && spec.min >= 0
      ? NON_NEGATIVE_INTEGER_PATTERN
      : INTEGER_PATTERN;
    if (!pattern.test(trimmed)) return Number.NaN;
  }
  return Number(trimmed);
};

function OverridableInputControl({
  ariaLabel,
  inheritLabel,
  onChange,
  readOnly,
  spec,
  value,
}: {
  ariaLabel: string;
  inheritLabel: string;
  onChange: (next: number | string | undefined) => void;
  readOnly: boolean;
  spec: Extract<UpstreamOptionSpec, { readonly kind: 'number' | 'string' }>;
  value: number | string | undefined;
}) {
  const { t } = useTranslation();
  const [syncedValue, setSyncedValue] = useState(value);
  const [draft, setDraft] = useState(() => (value === undefined ? '' : String(value)));
  if (value !== syncedValue) {
    setSyncedValue(value);
    setDraft(value === undefined ? '' : String(value));
  }

  const parsedDraft = draft === ''
    ? undefined
    : spec.kind === 'number'
      ? parseNumberDraft(draft, spec)
      : draft;
  const invalid = parsedDraft !== undefined && describeOptionValueError(spec, parsedDraft) !== null;

  const handleChange = (raw: string) => {
    if (readOnly) return;
    setDraft(raw);
    if (raw === '') {
      setSyncedValue(undefined);
      onChange(undefined);
      return;
    }
    const candidate = spec.kind === 'number' ? parseNumberDraft(raw, spec) : raw;
    if (describeOptionValueError(spec, candidate) !== null) return;
    setSyncedValue(candidate);
    onChange(candidate);
  };

  return (
    <Field
      validationMessage={invalid ? t('upstreams.editor.options.invalidInput') : undefined}
      validationState={invalid ? 'error' : 'none'}
    >
      <Input
        aria-label={ariaLabel}
        inputMode={spec.kind === 'number' ? (spec.integer === true ? 'numeric' : 'decimal') : undefined}
        onChange={(_, data) => handleChange(data.value)}
        placeholder={inheritLabel}
        readOnly={readOnly}
        value={draft}
      />
    </Field>
  );
}

type ScalarUpstreamOptionValue = boolean | number | string | PresetOrStringOptionValue;
type ParentOptionsMap = {
  readonly [K in UpstreamOptionId]: ResolvedUpstreamOptionValue<UpstreamOptionValues[K]> | null;
};

const formatParentOptionLabel = (
  parent: ResolvedUpstreamOptionValue<ScalarUpstreamOptionValue> | null,
  spec: Exclude<UpstreamOptionSpec, { readonly kind: 'budgetThresholds' }>,
  enumLabels: Readonly<Record<string, string>> | undefined,
  zeroLabel: string | undefined,
  t: TFunction,
): string => {
  if (parent === null) return t('upstreams.editor.options.defaultUnavailable');
  const source = parent.source as InheritedOptionSource;
  if (spec.kind === 'boolean') {
    return formatInheritedOptionLabel(t(parent.value ? 'ui.on' : 'ui.off'), source, t);
  }
  if (spec.kind === 'enum') {
    return formatInheritedOptionLabel(enumLabels?.[String(parent.value)] ?? String(parent.value), source, t);
  }
  if (spec.kind === 'presetOrString') {
    const parentValue = parent.value as PresetOrStringOptionValue;
    const parentLabel = 'preset' in parentValue
      ? (enumLabels?.[parentValue.preset] ?? parentValue.preset)
      : parentValue.value;
    return formatInheritedOptionLabel(parentLabel, source, t);
  }
  if (spec.kind === 'number' && zeroLabel !== undefined && parent.value === 0) {
    return formatInheritedOptionLabel(zeroLabel, source, t);
  }
  return formatInheritedOptionLabel(String(parent.value), source, t);
};

export function UpstreamOptionControl({
  ariaLabel,
  enumLabels,
  onChange,
  parent,
  readOnly = false,
  spec,
  suggestions,
  value,
  zeroLabel,
}: {
  ariaLabel: string;
  enumLabels?: Readonly<Record<string, string>> | undefined;
  onChange: (next: ScalarUpstreamOptionValue | undefined) => void;
  parent: ResolvedUpstreamOptionValue<ScalarUpstreamOptionValue> | null;
  readOnly?: boolean | undefined;
  spec: Exclude<UpstreamOptionSpec, { readonly kind: 'budgetThresholds' }>;
  suggestions?: readonly string[] | undefined;
  value: ScalarUpstreamOptionValue | undefined;
  zeroLabel?: string | undefined;
}) {
  const { t } = useTranslation();
  const inheritLabel = formatParentOptionLabel(parent, spec, enumLabels, zeroLabel, t);

  if (spec.kind === 'boolean') {
    return (
      <OverridableBooleanControl
        ariaLabel={ariaLabel}
        inheritLabel={inheritLabel}
        onChange={onChange}
        readOnly={readOnly}
        value={value as boolean | undefined}
      />
    );
  }

  if (spec.kind === 'enum') {
    const options = spec.values.map(choice => ({
      value: choice,
      label: enumLabels?.[choice] ?? choice,
    }));
    return (
      <OverridableEnumControl
        ariaLabel={ariaLabel}
        inheritLabel={inheritLabel}
        onChange={onChange}
        options={options}
        readOnly={readOnly}
        value={value as string | undefined}
      />
    );
  }

  if (spec.kind === 'presetOrString') {
    const presets = spec.presets.map(choice => ({
      value: choice,
      label: enumLabels?.[choice] ?? choice,
    }));
    return (
      <OverridablePresetComboboxControl
        ariaLabel={ariaLabel}
        inheritLabel={inheritLabel}
        onChange={onChange}
        presets={presets}
        readOnly={readOnly}
        spec={spec}
        suggestions={suggestions}
        value={value as PresetOrStringOptionValue | undefined}
      />
    );
  }

  return (
    <OverridableInputControl
      ariaLabel={ariaLabel}
      inheritLabel={inheritLabel}
      onChange={onChange}
      readOnly={readOnly}
      spec={spec}
      value={value as number | string | undefined}
    />
  );
}

const FALLBACK_MAX_TOKENS_SUGGESTIONS: readonly string[] = ['4096', '8192', '16384', '32768', '65536'];

const OPTION_ICONS: Record<UpstreamOptionId, ComponentType> = {
  usageCachedTokensAccounting: Calculator24Regular,
  usageReasoningTokensAccounting: Calculator24Regular,
  stripPromptCacheKey: KeyReset24Regular,
  forceBreakPrefixCache: ArrowShuffle24Regular,
  onClientDisconnect: PlugDisconnected24Regular,
  instructionRole: PersonSwap24Regular,
  inlineSystem: ChatSettings24Regular,
  mergeConsecutiveSameRole: Merge24Regular,
  emptyToolsToolChoiceNone: BoxDismiss24Regular,
  minMaxTokens: NumberSymbol24Regular,
  budgetToEffortThresholds: BrainCircuit24Regular,
  openaiChatCompletionsTargetProtocol: ArrowRouting24Regular,
  openaiChatCompletionsMaxTokensParam: NumberSymbol24Regular,
  openaiChatCompletionsDisableThinkingStyle: BrainCircuit24Regular,
  openaiChatCompletionsContinuousUsageStats: Calculator24Regular,
  openaiChatCompletionsJsonSchemaFallback: Code24Regular,
  openaiChatCompletionsStrictFieldWhitelist: ShieldTask24Regular,
  openaiChatCompletionsToolResultMedia: ImageMultiple24Regular,
  openaiChatCompletionsCustomTools: WrenchScrewdriver24Regular,
  openaiResponsesTargetProtocol: ArrowRouting24Regular,
  openaiResponsesDisableThinkingStyle: BrainCircuit24Regular,
  openaiResponsesCompaction: ArrowMinimizeVertical24Regular,
  openaiResponsesWebSearch: GlobeSearch24Regular,
  openaiResponsesImageGeneration: ImageSparkle24Regular,
  openaiResponsesCollaboration: PeopleTeam24Regular,
  openaiResponsesCustomTools: WrenchScrewdriver24Regular,
  openaiResponsesAgentMessages: Bot24Regular,
  openaiResponsesStandaloneToolOutput: BoxArrowUp24Regular,
  openaiResponsesNullUnresolvedFunctionCallNamespace: BracesVariable24Regular,
  openaiResponsesStore: Database24Regular,
  openaiResponsesPersistentEffort: Timer24Regular,
  anthropicMessagesTargetProtocol: ArrowRouting24Regular,
  anthropicMessagesWebSearch: GlobeSearch24Regular,
  anthropicMessagesSafeguards: ShieldTask24Regular,
  anthropicMessagesStripBillingAttribution: Receipt24Regular,
  anthropicMessagesFallbackMaxTokens: NumberSymbol24Regular,
  geminiGenerateContentTargetProtocol: ArrowRouting24Regular,
  geminiGenerateContentWebSearch: GlobeSearch24Regular,
  geminiGenerateContentUrlContext: Link24Regular,
  geminiGenerateContentMissingThoughtSignature: ShieldTask24Regular,
};

const OPTIONS_BY_GROUP: Record<UpstreamOptionGroupId, readonly UpstreamOptionId[]> = {
  general: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'general'),
  messagesAndTools: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'messagesAndTools'),
  openaiChatCompletions: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'openaiChatCompletions'),
  openaiResponses: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'openaiResponses'),
  anthropicMessages: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'anthropicMessages'),
  geminiGenerateContent: UPSTREAM_OPTION_IDS.filter(id => UPSTREAM_OPTION_SPECS[id].group === 'geminiGenerateContent'),
};

const useEditorStyles = makeStyles({
  root: {
    display: 'grid',
    rowGap: '12px',
    minWidth: 0,
  },
  filterBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
  },
  searchWrap: {
    flexGrow: 1,
    flexBasis: '200px',
    minWidth: '160px',
  },
});

export function UpstreamOptionsEditor({
  defaults,
  inherited,
  modelEfforts,
  modelProfiles,
  onChange,
  readOnly = false,
  scope,
  value,
}: {
  defaults: UpstreamOptionDefaults | null;
  inherited?: UpstreamOptionOverrides | undefined;
  modelEfforts?: readonly string[] | undefined;
  modelProfiles: readonly ModelOptionProfile[];
  onChange: (value: UpstreamOptionOverrides) => void;
  readOnly?: boolean | undefined;
  scope: 'upstream' | 'model';
  value: UpstreamOptionOverrides;
}) {
  const { t } = useTranslation();
  const styles = useEditorStyles();
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyOverridden, setOnlyOverridden] = useState(false);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = trimmedQuery !== '' || onlyOverridden;

  const parentOptions = useMemo<ParentOptionsMap>(() => {
    if (defaults !== null) {
      return resolveUpstreamOptionsWithSource(
        defaults,
        inherited === undefined ? [] : [{ scope: 'upstream', overrides: inherited }],
      );
    }
    const resolved = {} as Record<UpstreamOptionId, ResolvedUpstreamOptionValue<unknown> | null>;
    for (const id of UPSTREAM_OPTION_IDS) {
      const inheritedValue = inherited?.[id];
      resolved[id] = inheritedValue === undefined ? null : { value: inheritedValue, source: 'upstream' };
    }
    return resolved as ParentOptionsMap;
  }, [defaults, inherited]);

  const visibility = useMemo(
    () => computeOptionVisibility(modelProfiles, scope, inherited, value),
    [inherited, modelProfiles, scope, value],
  );

  const visibleOverrideCount = useMemo(() => {
    let count = 0;
    for (const id of visibility.visibleOptionIds) {
      if (value[id] !== undefined) count += 1;
    }
    return count;
  }, [value, visibility.visibleOptionIds]);

  const setOption = <K extends UpstreamOptionId>(
    id: K,
    nextValue: UpstreamOptionValues[K] | undefined,
  ) => {
    const next: Record<string, unknown> = { ...value };
    if (nextValue === undefined) delete next[id];
    else next[id] = nextValue;
    onChange(next as UpstreamOptionOverrides);
  };

  const optionDescription = (optionId: UpstreamOptionId): string =>
    isTargetProtocolOptionId(optionId)
      ? t(`upstreams.editor.options.entries.${optionId}.description.${scope}`)
      : t(`upstreams.editor.options.entries.${optionId}.description`);

  const optionDetails = (optionId: UpstreamOptionId): string =>
    isTargetProtocolOptionId(optionId) || optionId === 'minMaxTokens'
      ? t(`upstreams.editor.options.entries.${optionId}.details.${scope}`)
      : t(`upstreams.editor.options.entries.${optionId}.details`);

  const sections = UPSTREAM_OPTION_GROUPS.map(groupId => {
    const groupLabel = t(`upstreams.editor.options.groups.${groupId}`);
    const groupOptions = OPTIONS_BY_GROUP[groupId].filter(optionId => {
      if (!visibility.visibleOptionIds.has(optionId)) return false;
      if (onlyOverridden && value[optionId] === undefined) return false;
      if (trimmedQuery === '') return true;
      const label = t(`upstreams.editor.options.entries.${optionId}.label`).toLowerCase();
      const description = optionDescription(optionId).toLowerCase();
      return label.includes(trimmedQuery)
        || description.includes(trimmedQuery)
        || optionId.toLowerCase().includes(trimmedQuery);
    });

    if (groupOptions.length === 0) return null;

    const headerActions = groupId === 'openaiChatCompletions'
      && visibility.showChatCompletionsPresets
      && !isFiltering
      ? (
          <ChatCompletionsPresetLink
            onChange={onChange}
            overrides={value}
            parentOptions={parentOptions}
            readOnly={readOnly}
          />
        )
      : undefined;

    return (
      <Fragment key={groupId}>
        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader actions={headerActions} level={4} title={groupLabel} />
        </div>
        {groupOptions.map(optionId => {
          const OptionIcon = OPTION_ICONS[optionId];
          const label = t(`upstreams.editor.options.entries.${optionId}.label`);
          const description = optionDescription(optionId);
          const details = optionDetails(optionId);
          const ariaLabel = t('upstreams.editor.options.controlAriaLabel', {
            group: groupLabel,
            option: label,
          });
          if (optionId === 'budgetToEffortThresholds') {
            const parent = parentOptions.budgetToEffortThresholds;
            const currentValue = value.budgetToEffortThresholds;
            const defaultLabel = t('upstreams.editor.options.entries.budgetToEffortThresholds.defaultThresholds');
            const customLabel = t('upstreams.editor.options.entries.budgetToEffortThresholds.customThresholds');
            const inheritLabel = parent === null
              ? t('upstreams.editor.options.defaultUnavailable')
              : formatInheritedOptionLabel(
                  parent.source === 'upstream' ? customLabel : defaultLabel,
                  parent.source as InheritedOptionSource,
                  t,
                );
            return (
              <BudgetToEffortExpander
                key={optionId}
                action={
                  <OverridableEnumControl
                    ariaLabel={ariaLabel}
                    inheritLabel={inheritLabel}
                    onChange={next => {
                      if (next === undefined) {
                        setOption('budgetToEffortThresholds', undefined);
                      } else {
                        const seed = currentValue ?? parent?.value ?? DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS;
                        setOption('budgetToEffortThresholds', { ...seed });
                      }
                    }}
                    options={[{ value: 'custom', label: customLabel }]}
                    readOnly={readOnly}
                    value={currentValue === undefined ? undefined : 'custom'}
                  />
                }
                description={<InlineMarkdown>{description}</InlineMarkdown>}
                header={<OptionHeader details={details} label={label} />}
                icon={<OptionIcon />}
                onChange={next => setOption('budgetToEffortThresholds', next)}
                parent={parent}
                readOnly={readOnly}
                value={currentValue}
              />
            );
          }

          const scalarSpec = UPSTREAM_OPTION_SPECS[optionId];
          const presetValues = scalarSpec.kind === 'enum'
            ? scalarSpec.values
            : scalarSpec.kind === 'presetOrString'
              ? scalarSpec.presets
              : undefined;
          const enumLabels = presetValues !== undefined
            ? Object.fromEntries(presetValues.map(choice => [
                choice,
                t(`upstreams.editor.options.entries.${optionId}.values.${choice}` as Parameters<TFunction>[0]),
              ]))
            : undefined;

          let control: ReactNode;
          if (isTargetProtocolOptionId(optionId)) {
            const routeInfo = visibility.targetRoutes[optionId];
            if (routeInfo === undefined) {
              throw new Error(`Visible target-protocol option "${optionId}" is missing route metadata.`);
            }
            const routeLabels = enumLabels!;
            const inheritValueLabel = routeInfo.inheritedTarget !== null
              ? routeLabels[routeInfo.inheritedTarget]!
              : routeLabels.auto!;
            const inheritLabel = formatInheritedOptionLabel(inheritValueLabel, routeInfo.inheritedSource, t);
            const currentOverride = value[optionId];
            const options = routeInfo.selectableTargets.map(target => ({
              value: target as string,
              label: routeLabels[target]!,
            }));
            if (currentOverride !== undefined && !options.some(option => option.value === currentOverride)) {
              options.unshift({
                value: currentOverride,
                label: routeLabels[currentOverride]!,
              });
            }
            control = (
              <OverridableEnumControl
                ariaLabel={ariaLabel}
                inheritLabel={inheritLabel}
                onChange={next => setOption(optionId, next as UpstreamOptionValues[typeof optionId] | undefined)}
                options={options}
                readOnly={readOnly}
                value={currentOverride}
              />
            );
          } else {
            control = (
              <UpstreamOptionControl
                ariaLabel={ariaLabel}
                enumLabels={enumLabels}
                onChange={next => setOption(optionId, next as UpstreamOptionValues[typeof optionId] | undefined)}
                parent={parentOptions[optionId]}
                readOnly={readOnly}
                spec={scalarSpec}
                suggestions={
                  optionId === 'openaiResponsesPersistentEffort'
                    ? modelEfforts
                    : optionId === 'anthropicMessagesFallbackMaxTokens'
                      ? FALLBACK_MAX_TOKENS_SUGGESTIONS
                      : undefined
                }
                value={value[optionId]}
                zeroLabel={optionId === 'minMaxTokens' ? t('upstreams.editor.options.entries.minMaxTokens.zeroLabel') : undefined}
              />
            );
          }

          return (
            <SettingsCard
              key={optionId}
              action={control}
              description={<InlineMarkdown>{description}</InlineMarkdown>}
              header={<OptionHeader details={details} label={label} />}
              icon={<OptionIcon />}
            />
          );
        })}
      </Fragment>
    );
  }).filter(Boolean);

  return (
    <div className={styles.root}>
      <div className={styles.filterBar}>
        <div className={styles.searchWrap}>
          <Input
            aria-label={t('upstreams.editor.options.searchAriaLabel')}
            autoComplete="off"
            className="w-full"
            contentBefore={<SearchRegular />}
            onChange={(_, data) => setSearchQuery(data.value)}
            placeholder={t('upstreams.editor.options.searchPlaceholder')}
            spellCheck={false}
            value={searchQuery}
          />
        </div>
        <ToggleButton
          checked={onlyOverridden}
          className={CONTROL_ROW_CLASS}
          onClick={() => setOnlyOverridden(prev => !prev)}
        >
          {visibleOverrideCount > 0
            ? t('upstreams.editor.options.onlyOverriddenCount', { count: visibleOverrideCount })
            : t('upstreams.editor.options.onlyOverridden')}
        </ToggleButton>
      </div>

      {sections.length === 0
        ? (
            <EmptyState
              action={
                <Button
                  appearance="secondary"
                  onClick={() => {
                    setSearchQuery('');
                    setOnlyOverridden(false);
                  }}
                  type="button"
                >
                  {t('upstreams.editor.options.clearFilters')}
                </Button>
              }
              title={t('upstreams.editor.options.emptyTitle')}
            />
          )
        : <div className={SETTINGS_PAGE_CLASS}>{sections}</div>}
    </div>
  );
}
