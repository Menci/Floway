import { DeleteRegular } from '@fluentui/react-icons';
import { useId, useMemo } from 'react';
import { Controller, useFieldArray, useFormContext, useWatch } from 'react-hook-form';

import type { UpstreamRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { translateUpstreamKey, useRequiredUpstreamWebRegistration } from '../../upstreams';
import { HuePicker } from '../upstreams/hue-picker';
import { isOAuthUpstream, isPluginConfigReadOnly, modelPrefixIsValid, modelsEditable, publicModelId, type EditorAuxData, type RuntimeInfo, type UpstreamEditLevel, type UpstreamEditorValues } from './data';
import { ApiPathsSection, UpstreamKindConfigSection } from './upstream-kind-config';
import { MODEL_PREFIX_MAX_LENGTH, type UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { EditorSection } from '@floway-dev/upstream-web';
import {
  Dropdown,
  Input,
  infoLabelSlot,
  MultiselectCombobox,
  valuesAsOptions,
  PANEL_INSET_CLASS,
  ReorderHandle,
  useReorderList,
  StatusBadge,
  TooltipIconButton,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Button,
  Checkbox,
  Field,
  MessageBar,
  MessageBarBody,
  Option,
  Text,
} from '@floway-dev/web-winui';

const COMMON_COLO_LOCATIONS = [
  'HKG', 'NRT', 'KIX', 'TPE', 'ICN', 'SIN', 'BKK', 'KUL',
  'LAX', 'SJC', 'SEA', 'DFW', 'ORD', 'IAD', 'EWR', 'YYZ',
  'LHR', 'CDG', 'AMS', 'FRA', 'MAD', 'MXP', 'WAW', 'ARN',
  'SYD', 'AKL', 'GRU', 'JNB', 'DXB', 'BOM', 'DEL',
] as const;

export function UpstreamConfigSidebar({
  catalogAvailable,
  discovered,
  onPatch,
  editLevel,
  proxies,
  record,
  runtime,
}: {
  catalogAvailable: boolean;
  discovered: UpstreamModelConfig[];
  onPatch: (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;
  editLevel: UpstreamEditLevel;
  proxies: EditorAuxData['proxies'];
  record: UpstreamRecord;
  runtime: RuntimeInfo;
}) {
  const { t } = useTranslation();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const { control, formState: { errors } } = useFormContext<UpstreamEditorValues>();
  // Only a Full editor may change connection, metadata, proxies and options.
  // Models-level and view-only editors both read them; the difference between
  // the two lives in the model workspace, not in this sidebar.
  const immutable = editLevel !== 'full';
  const pluginConfigReadOnly = isPluginConfigReadOnly(record);
  const [config, state] = useWatch({ control, name: ['config', 'state'] });
  const usageRefreshRequirement = pluginConfigReadOnly
    ? undefined
    : registration.usageRefreshRequirement?.(config, state);
  const usageRefreshDisabled = usageRefreshRequirement?.disabled ?? false;
  const usageRefreshInfo = [
    t('upstreams.editor.usageRefresh.description'),
    usageRefreshRequirement?.hintKey !== undefined
      ? translateUpstreamKey(record.kind, usageRefreshRequirement.hintKey, { t })
      : '',
  ].filter(Boolean).join(' ');
  return <ScrollArea axes="vertical" className="h-full min-h-0 max-[1050px]:h-auto" noTabIndex viewportClassName="scroll-py-1">
    <div className={PANEL_INSET_CLASS}>
      <aside className="grid gap-7">
        <div className="contents">
          <EditorSection title={t('upstreams.editor.fields.name')}>
            <Controller
              control={control}
              name="name"
              render={({ field }) => (
                <Field
                  validationMessage={errors.name?.message ? t(errors.name.message) : undefined}
                  validationState={errors.name ? 'error' : 'none'}
                >
                  <Input
                    aria-label={t('upstreams.editor.fields.name')}
                    name={field.name}
                    onBlur={field.onBlur}
                    onChange={(_, data) => field.onChange(data.value)}
                    ref={field.ref}
                    readOnly={immutable}
                    required
                    value={field.value}
                  />
                </Field>
              )}
            />
          </EditorSection>
          <EditorSection inline title={t('upstreams.editor.sections.hue')}>
            <UpstreamHueEditor kind={record.kind} readOnly={immutable} />
          </EditorSection>
          <EditorSection
            title={t('upstreams.editor.sections.proxy')}
            description={isOAuthUpstream(record) ? t('upstreams.editor.proxy.description') : undefined}
          >
            <ProxyFallbackEditor proxies={proxies} readOnly={immutable} runtime={runtime} />
          </EditorSection>
          <EditorSection
            error={errors.config?.message ? translateUpstreamKey(record.kind, errors.config.message, { t }) : undefined}
            title={t('upstreams.editor.sections.connection')}
          >
            <UpstreamKindConfigSection
              readOnly={immutable}
              record={record}
              onPatch={onPatch}
            />
          </EditorSection>
          {registration.supportsUsageRefresh === true && <EditorSection
            title={t('upstreams.editor.usageRefresh.title')}
          >
            <Controller control={control} name="usageRefreshIntervalMinutes" render={({ field }) => (
              <Field
                label={{ children: infoLabelSlot(t('upstreams.editor.usageRefresh.interval'), usageRefreshInfo) }}
                validationMessage={errors.usageRefreshIntervalMinutes?.message ? t(errors.usageRefreshIntervalMinutes.message) : undefined}
                validationState={errors.usageRefreshIntervalMinutes ? 'error' : 'none'}
              >
                <Input
                  type="number"
                  disabled={usageRefreshDisabled}
                  min={0}
                  step={1}
                  placeholder="0"
                  name={field.name}
                  onBlur={field.onBlur}
                  ref={field.ref}
                  readOnly={immutable}
                  value={field.value === 0 ? '' : String(field.value)}
                  onChange={(_, data) => field.onChange(Number(data.value))}
                />
              </Field>
            )} />
          </EditorSection>}
          {!pluginConfigReadOnly && registration.ApiPathsSection !== undefined && (
            <EditorSection title={t('upstreams.editor.sections.apiPaths')}>
              <ApiPathsSection readOnly={immutable} record={record} />
            </EditorSection>
          )}
        </div>
        <EditorSection
          title={t('upstreams.editor.sections.prefix')}
          description={t('upstreams.editor.prefixDescription')}
        >
          <ModelPrefixEditor readOnly={immutable} />
        </EditorSection>
        <EditorSection title={t('upstreams.editor.sections.disabledModels')} description={t('upstreams.editor.disabledModelsHint')}>
          <DisabledModelsCombobox catalogAvailable={catalogAvailable} discovered={discovered} readOnly={!modelsEditable(editLevel)} />
        </EditorSection>
      </aside>
    </div>
  </ScrollArea>;
}

function UpstreamHueEditor({ kind, readOnly }: { kind: UpstreamRecord['kind']; readOnly: boolean }) {
  const { control } = useFormContext<UpstreamEditorValues>();
  return <Controller control={control} name="hue" render={({ field }) => (
    <HuePicker kind={kind} hue={field.value} onChange={field.onChange} readOnly={readOnly} />
  )} />;
}

// The sorted union of every model id this upstream can disable, which
// `__tests__/components/upstream-editor/disabled-models_test.ts` drives
// directly -- the export is that seam, not a second consumer.
export const buildDisabledModelOptions = (
  discovered: readonly UpstreamModelConfig[],
  manual: readonly UpstreamModelConfig[],
  disabled: readonly string[],
  catalogAvailable: boolean,
) => {
  const availableIds = new Set([...discovered, ...manual].map(publicModelId).filter(Boolean));
  const names = new Map([...discovered, ...manual].map(model => [publicModelId(model), model.display_name]));
  const missingIds = catalogAvailable ? new Set(disabled.filter(id => !availableIds.has(id))) : new Set<string>();
  return [...new Set([...availableIds, ...disabled])]
    .toSorted((left, right) => left.localeCompare(right))
    .map(id => ({ id, label: names.get(id) ?? id, missing: missingIds.has(id) }));
};

function DisabledModelsCombobox({ catalogAvailable, discovered, readOnly }: { catalogAvailable: boolean; discovered: UpstreamModelConfig[]; readOnly: boolean }) {
  const { t } = useTranslation();
  const { control, setValue } = useFormContext<UpstreamEditorValues>();
  const disabled = useWatch({ control, name: 'disabledPublicModelIds' });
  const manual = useWatch({ control, name: 'manualModels' });
  const options = useMemo(
    () => buildDisabledModelOptions(discovered, manual, disabled, catalogAvailable),
    [catalogAvailable, disabled, discovered, manual],
  );
  const { comboboxOptions, missing, missingSet } = useMemo(() => {
    const comboboxOptions = options.map(option => ({ value: option.id, label: option.label }));
    const missing = options.filter(option => option.missing).map(option => option.id);
    return { comboboxOptions, missing, missingSet: new Set(missing) };
  }, [options]);
  return <div className="grid gap-3">
    <MultiselectCombobox
      ariaLabel={t('upstreams.editor.sections.disabledModels')}
      onChange={next => setValue('disabledPublicModelIds', next, { shouldDirty: true })}
      options={comboboxOptions}
      readOnly={readOnly}
      placeholder={disabled.length === 0
        ? t('upstreams.editor.disabledModelsPlaceholder')
        : t('upstreams.editor.disabledModelsSelected', { count: disabled.length })}
      renderOption={({ value, label }) => <span className="flex items-center justify-between gap-3 min-w-0 w-full">
        <span className="grid min-w-0">
          <span className="truncate">{label}</span>
          {label !== value && <span className="font-mono text-fui-fg2 truncate">{value}</span>}
        </span>
        {missingSet.has(value) && <StatusBadge tone="warning">{t('upstreams.editor.disabledModelsUnavailable')}</StatusBadge>}
      </span>}
      value={disabled}
    />
    {missing.length > 0 && <MessageBar intent="warning" layout="multiline">
      <MessageBarBody>{t('upstreams.editor.disabledModelsMissing', { models: missing.join(', ') })}</MessageBarBody>
    </MessageBar>}
  </div>;
}

function ProxyFallbackEditor({ proxies, readOnly, runtime }: { proxies: EditorAuxData['proxies']; readOnly: boolean; runtime: RuntimeInfo }) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const { control } = useFormContext<UpstreamEditorValues>();
  const entries = useWatch({ control, name: 'proxyFallbackList' });
  const { fields, append, move, remove } = useFieldArray({ control, name: 'proxyFallbackList' });
  const reorder = useReorderList({ length: fields.length, onReorder: move });
  const available = [
    { id: 'direct_connect', name: t('upstreams.editor.proxy.directConnect') },
    { id: 'direct_fetch', name: t('upstreams.editor.proxy.directFetch') },
    ...proxies,
  ];
  const hasUnmatchedColos = entries.length > 0 && !entries.some(entry => entry.colos === undefined);
  const hasLocationHint = runtime.kind === 'cloudflare';
  const hint = runtime.kind === 'cloudflare' ? t('upstreams.editor.proxy.colo', { colo: runtime.runtimeLocation }) : null;
  return <div
    aria-describedby={hint ? `${idPrefix}-hint` : undefined}
    {...reorder.listProps('grid gap-2')}
  >
    {fields.map((field, index) => <div {...reorder.itemProps(index, `grid gap-2 ${hasLocationHint ? `border-0 border-solid border-fui-divider py-2 ${reorder.position(index) === 0 ? 'pt-0' : 'border-t'}` : ''}`)} key={field.id}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <Controller control={control} name={`proxyFallbackList.${index}.id`} render={({ field: item }) => <Dropdown aria-label={t('upstreams.editor.sections.proxy')} readOnly={readOnly} selectedOptions={[item.value]} value={available.find(proxy => proxy.id === item.value)?.name ?? item.value} onOptionSelect={(_, data) => data.optionValue !== undefined && item.onChange(data.optionValue)}>{available.map(proxy => <Option key={proxy.id} value={proxy.id}>{proxy.name}</Option>)}</Dropdown>} />
        <div className="inline-flex">
          {!readOnly && <ReorderHandle {...reorder.handleProps(index)} label={t('upstreams.editor.actions.reorder')} />}
          {!readOnly && <TooltipIconButton danger icon={<DeleteRegular />} label={t('upstreams.editor.actions.remove')} onClick={() => remove(index)} />}
        </div>
      </div>
      {runtime.kind === 'cloudflare' && <Controller control={control} name={`proxyFallbackList.${index}.colos`} render={({ field: item }) => <ColoCombobox current={runtime.runtimeLocation} onChange={item.onChange} readOnly={readOnly} value={item.value ?? []} />} />}
    </div>)}
    <Text size={200} className="text-fui-fg2">{t(entries.length === 0
      ? 'upstreams.editor.proxy.empty'
      : hasLocationHint ? 'upstreams.editor.proxy.orderColo' : 'upstreams.editor.proxy.order')}</Text>
    {!readOnly && <Button onClick={() => append({ id: 'direct_connect' })}>{t('upstreams.editor.proxy.add')}</Button>}
    {(hasLocationHint || hasUnmatchedColos) && <div className="grid">
      {hasUnmatchedColos && <Text size={200} className="text-fui-fg2">{t('upstreams.editor.proxy.unmatched')}</Text>}
      {hint && <Text id={`${idPrefix}-hint`} size={200} className="text-fui-fg2">{hint}</Text>}
    </div>}
  </div>;
}

function ColoCombobox({ current, onChange, readOnly, value }: { current: string; onChange: (value: string[] | undefined) => void; readOnly: boolean; value: string[] }) {
  const { t } = useTranslation();
  return <MultiselectCombobox
    ariaLabel={t('upstreams.editor.proxy.colos')}
    freeform
    normalizeValue={location => location.trim().toUpperCase()}
    // An empty whitelist is the absence of the field, not a field holding none.
    onChange={next => onChange(next.length === 0 ? undefined : next)}
    options={valuesAsOptions([...new Set([current, ...COMMON_COLO_LOCATIONS, ...value])])}
    placeholder={value.length === 0
      ? t('upstreams.editor.proxy.allColos')
      : t('upstreams.editor.proxy.colosSelected', { count: value.length })}
    readOnly={readOnly}
    renderOption={({ value: location }) => <span className="flex items-center justify-between gap-2 w-full"><span className="font-mono">{location}</span>{location === current && <StatusBadge tone="neutral">{t('upstreams.editor.proxy.currentColo')}</StatusBadge>}</span>}
    value={value}
  />;
}

function ModelPrefixEditor({ readOnly }: { readOnly: boolean }) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const { control, formState: { errors }, setValue } = useFormContext<UpstreamEditorValues>();
  // setValue rather than the Controller's onChange, so the prefix re-validates per keystroke.
  const commit = (value: UpstreamEditorValues['modelPrefix']) => setValue('modelPrefix', value, { shouldDirty: true, shouldValidate: true });
  return <Controller control={control} name="modelPrefix" render={({ field }) => {
    const value = field.value;
    const prefix = value?.prefix ?? '';
    const invalid = prefix !== '' && !modelPrefixIsValid(prefix);
    const update = (next: string) => commit(next ? { prefix: next, addressable: value?.addressable ?? ['unprefixed'], listed: value?.listed ?? ['unprefixed'] } : null);
    return <div className="grid gap-3">
      <Field
        validationState={errors.modelPrefix ? 'error' : 'none'}
        validationMessage={errors.modelPrefix?.message ? t(errors.modelPrefix.message, { max: MODEL_PREFIX_MAX_LENGTH }) : undefined}
      >
        <Input aria-label={t('upstreams.editor.sections.prefix')} value={prefix} onChange={(_, data) => update(data.value)} className="font-mono" placeholder="openrouter/" readOnly={readOnly} />
      </Field>
      {value && !invalid && <div className="grid gap-2">
        {(['unprefixed', 'prefixed'] as const).map(form => <div aria-labelledby={`${idPrefix}-${form}`} className="flex items-center justify-between gap-3" key={form} role="group">
          <Text id={`${idPrefix}-${form}`} size={200}>{t(`upstreams.editor.prefix.${form}`)}</Text>
          <div className="flex gap-2">
            <Checkbox label={t('upstreams.editor.prefix.addressable')} checked={value.addressable.includes(form)} readOnly={readOnly} onChange={(_, data) => {
              const set = new Set(value.addressable); if (data.checked) set.add(form); else if (set.size > 1) set.delete(form);
              commit({ ...value, addressable: [...set], listed: value.listed.filter(item => set.has(item)) });
            }} />
            <Checkbox label={t('upstreams.editor.prefix.listed')} disabled={!value.addressable.includes(form)} checked={value.listed.includes(form)} readOnly={readOnly} onChange={(_, data) => {
              const set = new Set(value.listed); if (data.checked) set.add(form); else set.delete(form);
              commit({ ...value, listed: [...set] });
            }} />
          </div>
        </div>)}
      </div>}
    </div>;
  }} />;
}
