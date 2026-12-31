import { DeleteRegular } from '@fluentui/react-icons';
import { useEffect, useId, useMemo, useRef } from 'react';

import type { UpstreamRecord } from '../../api/types';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { translateUpstreamKey, useRequiredUpstreamWebRegistration } from '../../upstreams';
import { limitKeysForKind, pruneLimitsForKind } from '../models/limits';
import { ModelLimitsFields } from '../models/limits-editor';
import { ModelModalitiesFields } from '../models/modalities-editor';
import {
  generationEndpointKeysFor,
  modelKindsFor,
  modelValidationIssues,
  publicModelId,
  shapeForKind,
  type ModelRow,
} from './data';
import { UpstreamOptionsEditor } from './options';
import { PricingEditor } from './pricing-editor';
import { DECISION_PROTOCOLS, type DecisionProtocol, DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import { DEFAULT_RERANK_PATHS, type RerankProtocol } from '@floway-dev/protocols/rerank';
import {
  defaultOutputModalitiesForEndpoints,
  hasChatEndpoint,
  hasImageEndpoint,
  hasTextGenerationEndpoint,
  modelSupportsImageOutput,
  reconcileGenerationForEndpoints,
  type GenerationModelInfo,
  type InputModality,
  type ModelEndpoints,
  type UpstreamModelConfig,
} from '@floway-dev/upstream-shared';
import { EditorSection, endpointOptionsFor, type ModelValidationField } from '@floway-dev/upstream-web';
import { applyFieldPatch, type FieldPatch } from '@floway-dev/web-lib';
import {
  Checkbox,
  CHECKBOX_LIST_CLASS,
  ChoiceGroup,
  Dropdown,
  Input,
  MultiselectCombobox,
  PANE_GAP_CLASS,
  Panel,
  SectionHeader,
  Switch,
  TWO_COLUMN_FORM_CLASS,
  valuesAsOptions,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import {
  Button,
  Field,
  MessageBar,
  MessageBarBody,
  Option,
  Text,
} from '@floway-dev/web-winui';

const reasoningPresets = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const DECISION_PROTOCOL_LABELS: Readonly<Record<DecisionProtocol, string>> = {
  'typesafe-systemone': 'System One',
  'openai-decisions': 'OpenAI Decisions',
  'gemini-decisions': 'Gemini Decisions',
};

const RERANK_PROTOCOLS: readonly RerankProtocol[] = [
  'cohere-v1',
  'cohere-v2',
  'jina-v1',
  'voyage-v1',
  'dashscope-compatible',
  'dashscope-native',
];

interface ProtocolTarget<P extends string> {
  protocol: P;
  path?: string;
}

function ProtocolTargetEditor<P extends string>({
  defaultPaths,
  onChange,
  pathHint,
  pathLabel,
  protocolLabel,
  protocolLabels,
  protocols,
  readOnly,
  showPath = true,
  value,
}: {
  defaultPaths: Readonly<Record<P, string>>;
  onChange: (target: ProtocolTarget<P>) => void;
  pathHint: string;
  pathLabel: string;
  protocolLabel: string;
  protocolLabels: (protocol: P) => string;
  protocols: readonly P[];
  readOnly: boolean;
  showPath?: boolean | undefined;
  value: Readonly<ProtocolTarget<P>>;
}) {
  const effectivePath = value.path ?? defaultPaths[value.protocol];
  return (
    <div className={`${TWO_COLUMN_FORM_CLASS} gap-3`}>
      <Field className="min-w-0" label={protocolLabel}>
        <Dropdown
          onOptionSelect={(_, data) => {
            const protocol = protocols.find(candidate => candidate === data.optionValue);
            if (protocol !== undefined) onChange({ ...value, protocol });
          }}
          readOnly={readOnly}
          selectedOptions={[value.protocol]}
          value={protocolLabels(value.protocol)}
        >
          {protocols.map(protocol => (
            <Option key={protocol} value={protocol}>{protocolLabels(protocol)}</Option>
          ))}
        </Dropdown>
      </Field>

      {showPath && (
        <Field
          className="min-w-0"
          hint={readOnly ? undefined : pathHint}
          label={pathLabel}
        >
          <Input
            className="!w-full font-mono"
            onChange={(_, data) => {
              if (readOnly) return;
              const path = data.value.trim();
              const { path: _path, ...rest } = value;
              onChange(path === '' ? rest : { ...rest, path });
            }}
            placeholder={readOnly ? undefined : defaultPaths[value.protocol]}
            readOnly={readOnly}
            value={readOnly ? effectivePath : (value.path ?? '')}
          />
        </Field>
      )}
    </div>
  );
}

export function ModelDetail({
  onChange,
  onDelete,
  onSourceChange,
  onUpstreamModelIdCommit,
  readOnly,
  record,
  revealValidation,
  row,
  section,
  upstreamOptions,
  optionDefaults,
}: {
  onChange: (value: UpstreamModelConfig) => void;
  onDelete: () => void;
  onSourceChange: (source: 'auto' | 'manual') => void;
  onUpstreamModelIdCommit: (upstreamModelId: string) => void;
  readOnly: boolean;
  record: UpstreamRecord;
  revealValidation: boolean;
  row: ModelRow;
  section: 'details' | 'options';
  upstreamOptions: UpstreamRecord['option_overrides'];
  optionDefaults?: UpstreamRecord['option_defaults'];
}) {
  const { t } = useTranslation();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const reasoningLabelId = useId();
  const upstreamIdRef = useRef<HTMLInputElement>(null);
  const fieldsReadOnly = readOnly || row.source !== 'manual';
  const patch = (next: FieldPatch<UpstreamModelConfig>) => {
    if (fieldsReadOnly) return;
    onChange(applyFieldPatch(row.config, next));
  };
  const setKind = (kind: UpstreamModelConfig['kind']) => {
    const shaped = shapeForKind(kind, row.config, record.kind);
    const keepChatScope = kind === 'generation' && hasChatEndpoint(shaped.endpoints);
    patch({
      kind,
      generation: kind === 'generation' ? row.config.generation : undefined,
      // Only conversational endpoints carry opaque history blobs, so the scope goes with them.
      opaqueBlobCompatibilityScope: keepChatScope ? (row.config.opaqueBlobCompatibilityScope ?? { bindToUpstream: true }) : undefined,
      rerankTarget: undefined,
      decisionTarget: undefined,
      // A model keeps only the limits its kind and endpoints can state, so a
      // value the form no longer shows is not written back as a budget the new
      // shape cannot mean.
      ...(kind !== row.config.kind ? { limits: pruneLimitsForKind(row.config.limits, kind, shaped.endpoints) } : {}),
      ...shaped,
    });
  };

  const updateEndpoints = (endpoints: ModelEndpoints) => patch(reconcileModelForEndpoints(row.config, endpoints));

  const updateLimit = (key: keyof NonNullable<UpstreamModelConfig['limits']>, raw: string) => {
    const limits = applyFieldPatch(row.config.limits ?? {}, { [key]: optionalNumber(raw) });
    patch({ limits: Object.keys(limits).length ? limits : undefined });
  };

  const updateGeneration = (update: FieldPatch<GenerationModelInfo>) =>
    patch({ generation: cleanGeneration(applyFieldPatch(row.config.generation ?? {}, update)) });

  const updateReasoning = (update: FieldPatch<NonNullable<GenerationModelInfo['reasoning']>>) => {
    const reasoning = applyFieldPatch(row.config.generation?.reasoning ?? {}, update);
    const hasControl = reasoning.effort !== undefined || reasoning.budget_tokens !== undefined || reasoning.adaptive === true;
    updateGeneration({ reasoning: hasControl ? reasoning : undefined });
  };

  const validationIssues = revealValidation ? modelValidationIssues(row.config, record.kind) : [];
  const validationMessage = (field: ModelValidationField) => {
    const issue = validationIssues.find(candidate => candidate.field === field);
    return issue ? <InlineMarkdown>{translateUpstreamKey(record.kind, issue.message, { t })}</InlineMarkdown> : undefined;
  };
  const upstreamIdErrorKey = validationIssues.find(candidate => candidate.field === 'upstreamModelId')?.message;
  const upstreamIdError = upstreamIdErrorKey ? <InlineMarkdown>{translateUpstreamKey(record.kind, upstreamIdErrorKey, { t })}</InlineMarkdown> : undefined;
  const summaryError = validationIssues.find(issue => issue.field === 'configuration' || issue.field === 'pricing' || issue.field === 'reasoning');
  const effort = row.config.generation?.reasoning?.effort;
  const budget = row.config.generation?.reasoning?.budget_tokens;
  const adaptive = row.config.generation?.reasoning?.adaptive === true;
  const hasReasoningControl = effort !== undefined || budget !== undefined || adaptive;
  const canDisable = row.config.generation?.reasoning?.can_disable === true;
  const opaqueBlobCompatibilityScope = row.config.opaqueBlobCompatibilityScope;
  const bindOpaqueBlobsToUpstream = opaqueBlobCompatibilityScope?.bindToUpstream ?? true;
  const decisionTargetSpec = registration.decisionTarget;
  const editableDecisionTarget = decisionTargetSpec?.mode === 'configurable';
  const displayedDecisionTarget = editableDecisionTarget
    ? (row.config.decisionTarget ?? { protocol: 'typesafe-systemone' })
    : row.config.decisionTarget ?? (decisionTargetSpec?.mode === 'fixed' ? decisionTargetSpec.target : undefined);
  const showDecisionPath = editableDecisionTarget
    || decisionTargetSpec?.mode !== 'fixed'
    || decisionTargetSpec.showPath !== false;

  const isGeneration = row.config.kind === 'generation';
  const hasChat = isGeneration && hasChatEndpoint(row.config.endpoints);
  const hasImage = isGeneration && hasImageEndpoint(row.config.endpoints);
  const showCapabilities = limitKeysForKind(row.config.kind, row.config.endpoints).length > 0;

  const updateOpaqueBlobCompatibilityScope = (
    update: FieldPatch<NonNullable<UpstreamModelConfig['opaqueBlobCompatibilityScope']>>,
  ) => patch({
    opaqueBlobCompatibilityScope: applyFieldPatch(opaqueBlobCompatibilityScope ?? { bindToUpstream: bindOpaqueBlobsToUpstream }, update),
  });

  useEffect(() => {
    if (revealValidation && upstreamIdErrorKey) upstreamIdRef.current?.focus();
  }, [revealValidation, upstreamIdErrorKey]);

  const modelProfiles = useMemo(() => [row.config], [row.config]);

  return (
    <div className="grid gap-3 min-w-0">
      <SectionHeader level={2} truncate title={row.config.display_name ?? publicModelId(row.config)} actions={
        <ChoiceGroup
          ariaLabel={t('models.editor.source')}
          items={[
            { value: 'auto', label: t('models.editor.auto'), disabled: readOnly || !row.hasAuto },
            { value: 'manual', label: t('models.editor.manual'), disabled: readOnly },
          ]}
          onChange={value => onSourceChange(value as 'auto' | 'manual')}
          value={row.source}
        />
      } />

      {section === 'options' ? <UpstreamOptionsEditor
        defaults={optionDefaults ?? record.option_defaults}
        inherited={upstreamOptions}
        modelEfforts={row.config.generation?.reasoning?.effort?.supported}
        modelProfiles={modelProfiles}
        readOnly={fieldsReadOnly}
        scope="model"
        value={row.config.optionOverrides ?? {}}
        onChange={optionOverrides => patch({ optionOverrides: Object.keys(optionOverrides).length === 0 ? undefined : optionOverrides })}
      /> : <Panel className="!grid !gap-5">
        {summaryError && <MessageBar intent="error"><MessageBarBody><InlineMarkdown>{translateUpstreamKey(record.kind, summaryError.message, { t })}</InlineMarkdown></MessageBarBody></MessageBar>}

        <EditorSection level={3} title={t('models.editor.identity')}>
          {/* This sits beside a 380px sidebar, so the available width and the
              width a media query can see are two different numbers. */}
          <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-4">
            <Field className="min-w-0" label={t('models.editor.displayName')}>
              <Input className="!w-full" placeholder={t('models.editor.displayNamePlaceholder')} readOnly={fieldsReadOnly} value={row.config.display_name ?? ''} onChange={(_, data) => patch({ display_name: data.value || undefined })} />
            </Field>
            <Field className="min-w-0" label={t('models.editor.kind')}>
              <Dropdown readOnly={fieldsReadOnly} selectedOptions={[row.config.kind]} value={t(`models.editor.kindValue.${row.config.kind}`)} onOptionSelect={(_, data) => data.optionValue !== undefined && setKind(data.optionValue as UpstreamModelConfig['kind'])}>
                {modelKindsFor(record.kind).map(kind => <Option key={kind} value={kind}>{t(`models.editor.kindValue.${kind}`)}</Option>)}
              </Dropdown>
            </Field>
            {(() => {
              const idField = registration.upstreamIdField;
              if (idField?.visible === false) return null;
              return <Field
                className="min-w-0"
                label={idField?.labelKey !== undefined
                  ? translateUpstreamKey(record.kind, idField.labelKey, { t })
                  : t('models.editor.upstreamId')}
                validationMessage={upstreamIdError}
                validationState={upstreamIdError ? 'error' : 'none'}
              >
                <Input
                  className="!w-full font-mono"
                  placeholder={idField?.placeholderKey !== undefined
                    ? translateUpstreamKey(record.kind, idField.placeholderKey, { t })
                    : undefined}
                  readOnly={fieldsReadOnly || row.hasAuto}
                  ref={upstreamIdRef}
                  value={row.config.upstreamModelId}
                  onBlur={() => onUpstreamModelIdCommit(row.config.upstreamModelId)}
                  onChange={(_, data) => patch({ upstreamModelId: data.value })}
                />
              </Field>;
            })()}
            <Field className="min-w-0" label={t('models.editor.publicId')}>
              <Input className="!w-full font-mono" placeholder={row.config.upstreamModelId || undefined} readOnly={fieldsReadOnly} value={row.config.publicModelId ?? ''} onChange={(_, data) => patch({ publicModelId: data.value || undefined })} />
            </Field>
          </div>
        </EditorSection>

        {isGeneration && <EditorSection error={validationMessage('endpoints')} level={3} title={t('models.editor.endpoints')}>
          <div className={`${TWO_COLUMN_FORM_CLASS} ${CHECKBOX_LIST_CLASS}`}>
            {endpointOptionsFor(generationEndpointKeysFor(record.kind)).map(({ key, label }) => <Checkbox
              checked={key in row.config.endpoints}
              readOnly={fieldsReadOnly}
              key={key}
              label={label}
              onChange={(_, data) => {
                const endpoints = { ...row.config.endpoints };
                if (data.checked) endpoints[key] = {}; else delete endpoints[key];
                updateEndpoints(endpoints);
              }}
            />)}
          </div>
        </EditorSection>}

        {row.config.kind === 'rerank' && row.config.rerankTarget && <EditorSection error={validationMessage('rerankTarget')} level={3} title={t('models.editor.rerankTarget')}>
          <ProtocolTargetEditor
            defaultPaths={DEFAULT_RERANK_PATHS}
            onChange={rerankTarget => patch({ rerankTarget })}
            pathHint={t('models.editor.rerankPathHint')}
            pathLabel={t(fieldsReadOnly ? 'models.editor.rerankPathReadOnly' : 'models.editor.rerankPath')}
            protocolLabel={t('models.editor.rerankProtocol')}
            protocolLabels={protocol => t(`models.editor.rerankProtocols.${protocol}`)}
            protocols={RERANK_PROTOCOLS}
            readOnly={fieldsReadOnly}
            value={row.config.rerankTarget}
          />
        </EditorSection>}

        {row.config.kind === 'decision' && displayedDecisionTarget !== undefined && <EditorSection error={validationMessage('decisionTarget')} level={3} title={t('models.editor.decisionTarget')}>
          <ProtocolTargetEditor
            defaultPaths={DEFAULT_DECISION_PATHS}
            onChange={decisionTarget => {
              if (editableDecisionTarget) patch({ decisionTarget });
            }}
            pathHint={t('models.editor.decisionPathHint')}
            pathLabel={t(fieldsReadOnly || !editableDecisionTarget ? 'models.editor.decisionPathReadOnly' : 'models.editor.decisionPath')}
            protocolLabel={t('models.editor.decisionProtocol')}
            protocolLabels={protocol => DECISION_PROTOCOL_LABELS[protocol]}
            protocols={DECISION_PROTOCOLS}
            readOnly={fieldsReadOnly || !editableDecisionTarget}
            showPath={showDecisionPath}
            value={displayedDecisionTarget}
          />
        </EditorSection>}

        {showCapabilities && <EditorSection level={3} title={t('models.editor.capabilities')}>
          <ModelLimitsFields
            columnGapClass="gap-4"
            endpoints={row.config.endpoints}
            kind={row.config.kind}
            limits={row.config.limits}
            onChange={updateLimit}
            readOnly={fieldsReadOnly}
            t={t}
          />
          {isGeneration && <ModelModalitiesFields
            endpoints={row.config.endpoints}
            generation={row.config.generation}
            readOnly={fieldsReadOnly}
            onChange={updateGeneration}
          />}
          {hasChat && <div aria-labelledby={reasoningLabelId} className="grid gap-3" role="group">
            <Text id={reasoningLabelId} weight="semibold">{t('models.editor.reasoning')}</Text>
            <div className="flex flex-wrap gap-4">
              <Switch checked={effort !== undefined} readOnly={fieldsReadOnly} label={t('models.editor.effortLevels')} onChange={(_, data) => updateReasoning({ effort: data.checked ? { supported: ['low', 'medium', 'high'], default: 'medium' } : undefined })} />
              <Switch checked={budget !== undefined} readOnly={fieldsReadOnly} label={t('models.editor.budgetTokens')} onChange={(_, data) => updateReasoning({ budget_tokens: data.checked ? {} : undefined })} />
              <Switch checked={adaptive} readOnly={fieldsReadOnly} label={t('models.editor.adaptive')} onChange={(_, data) => updateReasoning({ adaptive: data.checked ? true : undefined })} />
              <Switch checked={canDisable} disabled={!hasReasoningControl} readOnly={fieldsReadOnly} label={t('models.editor.canDisable')} onChange={(_, data) => updateReasoning({ can_disable: data.checked ? true : undefined })} />
            </div>
            {effort && <EffortEditor readOnly={fieldsReadOnly} effort={effort} onChange={next => updateReasoning({ effort: next })} t={t} />}
            {budget && <div className={`${TWO_COLUMN_FORM_CLASS} gap-4 max-w-[420px]`}>
              <NumberField label={t('models.editor.minimum')} placeholder={t('models.editor.exampleNumber', { value: '1024' })} readOnly={fieldsReadOnly} value={budget.min} onChange={raw => updateReasoning({ budget_tokens: numberRange(budget, 'min', raw) })} />
              <NumberField label={t('models.editor.maximum')} placeholder={t('models.editor.exampleNumber', { value: '32000' })} readOnly={fieldsReadOnly} value={budget.max} onChange={raw => updateReasoning({ budget_tokens: numberRange(budget, 'max', raw) })} />
            </div>}
          </div>}
        </EditorSection>}

        {/* Opaque blobs ride conversational history across models, so only
            conversational endpoints carry them. */}
        {hasChat && <EditorSection
          info={<span className="whitespace-pre-line">{t('models.editor.opaqueBlobCompatibilityHint')}</span>}
          level={3}
          title={t('models.editor.opaqueBlobCompatibility')}
        >
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Input
              aria-label={t('models.editor.opaqueBlobCompatibilityKey')}
              // `!`: Fluent's Input states its own min-width from a sheet injected
              // after the utility sheet, and without this floor the row never wraps.
              className="!min-w-[220px] flex-1 font-mono"
              placeholder={row.config.upstreamModelId}
              readOnly={fieldsReadOnly}
              value={opaqueBlobCompatibilityScope?.key ?? ''}
              onChange={(_, data) => updateOpaqueBlobCompatibilityScope({ key: data.value || undefined })}
            />
            <Switch
              checked={bindOpaqueBlobsToUpstream}
              className="flex-none"
              label={t('models.editor.bindOpaqueBlobsToUpstream')}
              readOnly={fieldsReadOnly}
              onChange={(_, data) => updateOpaqueBlobCompatibilityScope({ bindToUpstream: data.checked })}
            />
          </div>
        </EditorSection>}

        <EditorSection level={3} title={t('models.editor.pricing')} description={t('models.editor.pricingHint')}>
          <PricingEditor
            hasImageEndpoint={hasImage}
            readOnly={fieldsReadOnly}
            kind={row.config.kind}
            supportsImageOutput={modelSupportsImageOutput(row.config)}
            onChange={pricing => patch({ pricing })}
            value={row.config.pricing}
          />
        </EditorSection>

        {!fieldsReadOnly && <Button icon={<DeleteRegular />} onClick={onDelete}>
          {t('models.editor.delete')}
        </Button>}
      </Panel>}
    </div>
  );
}

function NumberField({ label, onChange, placeholder, readOnly, value }: { label: string; onChange: (raw: string) => void; placeholder: string; readOnly: boolean; value?: number | undefined }) {
  return <Field className="min-w-0" label={label}><Input className="!w-full" min={0} placeholder={placeholder} readOnly={readOnly} type="number" value={value === undefined ? '' : String(value)} onChange={(_, data) => onChange(data.value)} /></Field>;
}

function EffortEditor({ effort, onChange, readOnly, t }: { readOnly: boolean; effort: NonNullable<GenerationModelInfo['reasoning']>['effort'] & {}; onChange: (effort: NonNullable<GenerationModelInfo['reasoning']>['effort']) => void; t: TFunction }) {
  const supported = effort.supported;
  const setSupported = (values: readonly string[]) => onChange({
    supported: [...values],
    default: values.includes(effort.default) ? effort.default : values[0] ?? '',
  });
  return <div className={`grid grid-cols-[minmax(0,1fr)_minmax(180px,0.45fr)] ${PANE_GAP_CLASS} max-[760px]:grid-cols-1`}>
    <Field label={t('models.editor.supportedEfforts')}>
      <MultiselectCombobox
        closedLabel={supported.join(', ')}
        freeform
        normalizeValue={level => level.trim()}
        onChange={setSupported}
        options={valuesAsOptions([...new Set([...reasoningPresets, ...supported])])}
        placeholder={t('models.editor.effortPlaceholder')}
        readOnly={readOnly}
        value={supported}
      />
    </Field>
    <Field label={t('models.editor.defaultEffort')}>
      <Dropdown disabled={supported.length === 0} readOnly={readOnly} selectedOptions={[effort.default]} value={effort.default} onOptionSelect={(_, data) => data.optionValue !== undefined && onChange({ ...effort, default: data.optionValue })}>
        {supported.map(level => <Option key={level} value={level}>{level}</Option>)}
      </Dropdown>
    </Field>
  </div>;
}

const reconcileModelForEndpoints = (
  current: UpstreamModelConfig,
  endpoints: ModelEndpoints,
): FieldPatch<UpstreamModelConfig> => {
  // Preserve draft fields when the operator temporarily clears the last
  // checkbox before selecting a replacement endpoint.
  if (Object.keys(endpoints).length === 0) return { endpoints };

  const hasChat = hasChatEndpoint(endpoints);
  let generation: GenerationModelInfo | undefined;
  if (hasChat) {
    generation = reconcileGenerationForEndpoints(current.generation, endpoints);
  } else {
    const defaultOutput = defaultOutputModalitiesForEndpoints(endpoints);
    // Only mixed completions + OpenAI Images lets the operator toggle `text`
    // output; pure completions and pure OpenAI Images have a single fixed output.
    const output = hasImageEndpoint(endpoints) && hasTextGenerationEndpoint(endpoints)
      ? (current.generation?.modalities?.output ?? defaultOutput)
      : defaultOutput;
    const input: readonly InputModality[] = endpoints.openaiImagesEdits !== undefined
      ? ['text', 'image']
      : ['text'];
    generation = reconcileGenerationForEndpoints({ modalities: { input, output } }, endpoints);
  }

  return {
    endpoints,
    generation,
    limits: pruneLimitsForKind(current.limits, current.kind, endpoints),
    opaqueBlobCompatibilityScope: hasChat
      ? (current.opaqueBlobCompatibilityScope ?? { bindToUpstream: true })
      : undefined,
  };
};

const optionalNumber = (raw: string): number | undefined => raw === '' ? undefined : Number.isFinite(Number(raw)) && Number(raw) >= 0 ? Number(raw) : undefined;
const cleanGeneration = (generation: GenerationModelInfo): GenerationModelInfo | undefined => generation.modalities || generation.image_detail_original !== undefined || generation.reasoning ? generation : undefined;
const numberRange = (range: { min?: number; max?: number }, key: 'min' | 'max', raw: string) => applyFieldPatch(range, { [key]: optionalNumber(raw) });
