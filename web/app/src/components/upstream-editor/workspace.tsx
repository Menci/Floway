import {
  AddRegular,
  CheckmarkCircleRegular,
  ChevronRightRegular,
  CodeRegular,
  DeleteRegular,
  EditRegular,
  SearchRegular,
} from '@fluentui/react-icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Controller, useFieldArray, useFormContext, useWatch } from 'react-hook-form';
import { useSearchParams } from 'react-router';

import type { UpstreamRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { upstreamWebRegistry, useRequiredUpstreamWebRegistration } from '../../upstreams';
import { MODEL_ERROR_EDITOR_LENGTH, modelErrorExcerpt } from '../upstreams/model-error';
import type { ModelListingFailure, ModelRow, UpstreamEditLevel, UpstreamEditorValues } from './data';
import {
  canFetchModelCatalog,
  fetchesRemoteCatalog,
  isPersisted,
  isPluginConfigReadOnly,
  manualModelsSupported,
  modelsEditable,
  modelValidationIssues,
  publicModelId,
  shapeForKind,
} from './data';
import { ModelDetail } from './model-detail';
import { parseModels, serializeModels } from './models-yaml';
import { UpstreamOptionsEditor } from './options';
import type { ModelOptionProfile } from './options-visibility';
import {
  kindForEndpoints,
  type UpstreamKind,
  type UpstreamModelConfig,
} from '@floway-dev/upstream-shared';
import { useLocale } from '@floway-dev/web-i18n';
import { canonicalJson, dateTime, useEntryRewrite, useMediaQuery } from '@floway-dev/web-lib';
import {
  AdaptiveTime,
  BackNavigationButton,
  ConfirmDialog,
  CONTROL_ROW_CLASS,
  copyOutcomeIcon,
  EmptyStateLine,
  Input,
  OutcomeMessageBar,
  Panel,
  ResourceListActions,
  ResourceListEmptyState,
  ResourceListPanel,
  RowTitleButton,
  SectionHeader,
  stopRowSelection,
  Switch,
  TABLE_ACTIONS_WIDTH,
  TableActions,
  TableActionsHeader,
  TableCentredCell,
  TableCentredHeader,
  TableColumns,
  TooltipIconButton,
  TruncationTooltip,
  useCopyLabel,
  useCopyToClipboard,
  useDangerTextClass,
  useDialogInvocation,
  useNarrowListItemClass,
} from '@floway-dev/web-ui';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import {
  Button,
  List,
  ListItem,
  Tab,
  TabList,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
} from '@floway-dev/web-winui';

type ModelView = 'list' | 'detail' | 'yaml';
type WorkspaceTab = 'config' | 'models' | 'options';
/** An edit typed into the YAML view and not yet applied, with whatever the last apply said about it. */
export interface ModelsYamlDraft {
  baseline: string;
  text: string;
  error: string | null;
}
interface WorkspaceLocation {
  tab: WorkspaceTab;
  model: string | null;
  section: ModelDetailTab;
  view: 'list' | 'yaml';
}
interface ModelSelection {
  locator: string;
  manualIndex: number | null;
  rowKey: string | null;
}

const TAB_PARAM = 'tab';
const MODEL_PARAM = 'model';
const SECTION_PARAM = 'section';
const VIEW_PARAM = 'view';
type ModelDetailTab = 'details' | 'options';

// The form fields the models and options sections edit; every other field is
// shown by the configuration section.
const WORKSPACE_FIELDS: ReadonlySet<string> = new Set(['manualModels', 'disabledPublicModelIds', 'optionOverrides']);
export const isConfigSectionError = (field: string): boolean => !WORKSPACE_FIELDS.has(field);

/** The editor's address with the configuration section open. */
export const configSectionSearch = (current: URLSearchParams): URLSearchParams => {
  const search = new URLSearchParams(current);
  search.set(TAB_PARAM, 'config');
  search.delete(MODEL_PARAM);
  search.delete(SECTION_PARAM);
  return search;
};

/** The editor's address with the YAML models section open. */
export const modelsYamlSectionSearch = (current: URLSearchParams, sectioned: boolean): URLSearchParams => {
  const search = new URLSearchParams(current);
  if (sectioned) search.set(TAB_PARAM, 'models'); else search.delete(TAB_PARAM);
  search.delete(MODEL_PARAM);
  search.delete(SECTION_PARAM);
  search.set(VIEW_PARAM, 'yaml');
  return search;
};

// A sectioned workspace opens on the configuration, the pane a two-column
// editor puts first; an address naming a model or the YAML view is still a
// models address, whichever layout reads it.
const workspaceTab = (params: URLSearchParams, sectioned: boolean): WorkspaceTab => {
  const requested = params.get(TAB_PARAM);
  if (requested === 'options' || requested === 'models') return requested;
  if (requested === 'config' && sectioned) return 'config';
  if (!sectioned || params.has(MODEL_PARAM) || params.get(VIEW_PARAM) === 'yaml') return 'models';
  return 'config';
};

// Where the model table no longer fits beside the card's inset and gives way
// to a list, as the API key table does at the same width.
const MODEL_LIST_QUERY = '(max-width: 760px)';

export type ModelsYamlEditorComponent = (props: {
  onChange: (value: string) => void;
  value: string;
}) => ReactNode;

let loadedModelsYamlEditor: ModelsYamlEditorComponent | null = null;
let pendingModelsYamlEditor: Promise<ModelsYamlEditorComponent> | null = null;

export const preloadModelsYamlEditor = (): Promise<ModelsYamlEditorComponent> => {
  if (loadedModelsYamlEditor !== null) return Promise.resolve(loadedModelsYamlEditor);
  pendingModelsYamlEditor ??= import('./models-yaml-editor').then(
    module => {
      loadedModelsYamlEditor = module.default;
      return module.default;
    },
    (error: unknown) => {
      pendingModelsYamlEditor = null;
      throw error;
    },
  );
  return pendingModelsYamlEditor;
};

export const shouldPreloadModelsYaml = (
  request: Request,
  kind: UpstreamKind,
  allowYaml = true,
): boolean => {
  if (!allowYaml || upstreamWebRegistry.find(kind)?.catalogMode === 'remote') return false;
  const { searchParams } = new URL(request.url);
  return !searchParams.has(MODEL_PARAM) && searchParams.get(VIEW_PARAM) === 'yaml';
};

const isAutoFetchEnabled = (
  record: UpstreamRecord,
  registration: ReturnType<typeof useRequiredUpstreamWebRegistration>,
  config: UpstreamEditorValues['config'],
): boolean => isPluginConfigReadOnly(record) || registration.autoFetchEnabled === undefined
  ? true
  : registration.autoFetchEnabled(config);

export function UpstreamWorkspace({
  configPane,
  discovered,
  editLevel,
  modelsYamlDraft,
  modelsError,
  modelsLoading,
  onModelsYamlDraftChange,
  onRefreshModels,
  record,
}: {
  /** Given, the configuration is a section of this workspace rather than a pane beside it. */
  configPane?: ReactNode | undefined;
  discovered: UpstreamModelConfig[];
  editLevel: UpstreamEditLevel;
  modelsYamlDraft: ModelsYamlDraft | null;
  modelsError: ModelListingFailure | null;
  modelsLoading: boolean;
  onModelsYamlDraftChange: (draft: ModelsYamlDraft | null) => void;
  onRefreshModels: () => void;
  record: UpstreamRecord;
}) {
  const { t } = useTranslation();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const dangerText = useDangerTextClass();
  const { control, formState: { errors, submitCount }, getValues } = useFormContext<UpstreamEditorValues>();
  const editedConfig = useWatch({ control, name: 'config' });
  const watchedManualModels = useWatch({ control, name: 'manualModels' });
  const optionDefaults = record.option_defaults === null ? null : (registration.optionDefaultsForConfig?.(editedConfig, record.option_defaults) ?? record.option_defaults);
  const autoFetchEnabled = isAutoFetchEnabled(record, registration, editedConfig);
  const upstreamModelProfiles = useMemo<readonly ModelOptionProfile[]>(() => {
    const visibleDiscovered = autoFetchEnabled ? discovered : [];
    const manualIds = new Set(watchedManualModels.map(m => m.upstreamModelId));
    const effectiveModels = [
      ...watchedManualModels,
      ...visibleDiscovered.filter(m => !manualIds.has(m.upstreamModelId)),
    ];
    if (effectiveModels.length > 0) return effectiveModels;
    if (isPluginConfigReadOnly(record) || registration.defaultEndpointsForConfig === undefined) return [];
    const defaultEndpoints = registration.defaultEndpointsForConfig(editedConfig);
    return [{
      kind: kindForEndpoints(defaultEndpoints),
      endpoints: defaultEndpoints,
    }];
  }, [autoFetchEnabled, discovered, editedConfig, record, registration, watchedManualModels]);
  const [params, setParams] = useSearchParams();
  const rewrite = useEntryRewrite();
  // The YAML text is a projection of the manual models — serialized on the way
  // in, parsed back on the way out — so the only thing that has to be state is
  // an edit that has not been applied yet. Holding just that draft is what lets
  // every entrance into the view show the same text: there is nothing for a
  // link, a reload or the button to remember to seed.
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(null);
  const [modelValidationAttempted, setModelValidationAttempted] = useState(false);
  const [YamlEditor, setYamlEditor] = useState<ModelsYamlEditorComponent | null>(() => loadedModelsYamlEditor);
  const transitionTokenRef = useRef(0);
  const workspaceScrollRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const sectioned = configPane !== undefined;

  // `model` is only a reloadable locator. The mounted editor uses the
  // field-array row id, so renames and temporary duplicate ids cannot retarget
  // or remount it.
  const tab = workspaceTab(params, sectioned);
  const selectedUpstreamModelId = params.get(MODEL_PARAM);
  // A provider-owned catalog has no manual models to write, so its editor is
  // not addressable either — a typed `?view=yaml` lands on the list rather than
  // on an editable buffer the upstream would never store. The same applies to
  // a view-only editor, which may read the list but not edit it.
  const editableCatalog = manualModelsSupported(record, registration);
  const editableModels = modelsEditable(editLevel);
  const requestedModelView: ModelView = selectedUpstreamModelId !== null
    ? 'detail'
    : params.get(VIEW_PARAM) === 'yaml' && editableCatalog && editableModels ? 'yaml' : 'list';
  const resolvedYamlEditor = YamlEditor ?? loadedModelsYamlEditor;
  const modelView: ModelView = requestedModelView === 'yaml' && resolvedYamlEditor === null ? 'list' : requestedModelView;
  const modelDetailTab: ModelDetailTab = params.get(SECTION_PARAM) === 'options' ? 'options' : 'details';
  const showModelDetail = modelView === 'detail';

  useEffect(() => {
    if (requestedModelView !== 'yaml' || resolvedYamlEditor !== null) return;
    let active = true;
    void preloadModelsYamlEditor().then(Editor => {
      if (active) setYamlEditor(() => Editor);
    });
    return () => {
      active = false;
    };
  }, [requestedModelView, resolvedYamlEditor]);

  // The draft lives exactly as long as the view it belongs to, and the view is
  // the URL rather than any mounted component. Leaving drops it, so re-entering
  // projects the models again instead of resurrecting an abandoned edit.
  useEffect(() => {
    if (requestedModelView !== 'yaml' && modelsYamlDraft !== null) onModelsYamlDraftChange(null);
  }, [modelsYamlDraft, onModelsYamlDraftChange, requestedModelView]);

  // Replace rather than push: moving around inside one editor is not a place
  // the back button should have to walk out of a step at a time.
  const commitLocation = useCallback((next: WorkspaceLocation) => {
    setParams(previous => {
      const search = new URLSearchParams(previous);
      for (const [key, value] of Object.entries({
        // Sectioned, every tab is written out: a bare address opens the
        // configuration there, but a model or the YAML view would read as models.
        [TAB_PARAM]: !sectioned && next.tab === 'models' ? null : next.tab,
        [MODEL_PARAM]: next.model,
        [SECTION_PARAM]: next.model !== null && next.section === 'options' ? 'options' : null,
        [VIEW_PARAM]: next.model === null && next.view === 'yaml' ? 'yaml' : null,
      })) {
        if (value === null) search.delete(key); else search.set(key, value);
      }
      return search;
    }, rewrite);
  }, [rewrite, sectioned, setParams]);

  const navigate = useCallback((next: WorkspaceLocation) => {
    const token = ++transitionTokenRef.current;
    if (next.model === null && next.view === 'yaml' && loadedModelsYamlEditor === null) {
      void preloadModelsYamlEditor().then(Editor => {
        if (transitionTokenRef.current !== token) return;
        setYamlEditor(() => Editor);
        commitLocation(next);
      });
      return;
    }
    if (loadedModelsYamlEditor !== null && YamlEditor === null) {
      setYamlEditor(() => loadedModelsYamlEditor);
    }
    commitLocation(next);
  }, [YamlEditor, commitLocation]);

  const changeModelView = (next: ModelView) => navigate({
    tab,
    model: next === 'detail' ? selectedUpstreamModelId : null,
    section: 'details',
    view: next === 'yaml' ? 'yaml' : 'list',
  });
  const openModel = (selection: ModelSelection | null) => {
    setModelSelection(selection);
    setModelValidationAttempted(false);
    navigate({ tab, model: selection?.locator ?? null, section: 'details', view: 'list' });
  };
  const selectedManualIndex = modelSelection
    ? modelSelection.manualIndex
    : selectedUpstreamModelId === null
      ? null
      : getValues('manualModels').findIndex(model => model.upstreamModelId === selectedUpstreamModelId);
  const leaveModel = () => {
    if (selectedManualIndex !== null && selectedManualIndex >= 0) {
      const model = getValues('manualModels')[selectedManualIndex];
      if (model && modelValidationIssues(model, record.kind).length > 0) {
        setModelValidationAttempted(true);
        return;
      }
    }
    openModel(null);
  };
  const commitModelLocator = (upstreamModelId: string) => {
    if (!modelSelection || upstreamModelId === modelSelection.locator) return;
    setModelSelection({ ...modelSelection, locator: upstreamModelId });
    navigate({ tab, model: upstreamModelId, section: modelDetailTab, view: 'list' });
  };
  useLayoutEffect(() => {
    workspaceScrollRef.current?.scrollTo({ left: 0, top: 0 });
    // Sectioned, the page scrolls instead, and a section opened from far down
    // the previous one would otherwise open at that depth.
    const section = sectionRef.current;
    if (sectioned && section && section.getBoundingClientRect().top < 0) section.scrollIntoView({ block: 'start' });
  }, [modelDetailTab, modelView, sectioned, tab]);
  const modelsWorkspace = (
    <ModelsWorkspace
      autoFetchEnabled={autoFetchEnabled}
      config={editedConfig}
      detailSection={modelDetailTab}
      discovered={discovered}
      editableModels={editableModels}
      manual={watchedManualModels}
      modelSelection={modelSelection}
      modelsError={modelsError}
      modelsLoading={modelsLoading}
      onModelLocatorCommit={commitModelLocator}
      onModelSelectionChange={setModelSelection}
      onOpenModel={openModel}
      onRefreshModels={onRefreshModels}
      onViewChange={changeModelView}
      onYamlDraftChange={onModelsYamlDraftChange}
      optionDefaults={optionDefaults}
      readOnly={!editableCatalog}
      record={record}
      revealValidation={modelValidationAttempted || submitCount > 0}
      selectedUpstreamModelId={selectedUpstreamModelId}
      view={modelView}
      YamlEditor={resolvedYamlEditor}
      yamlDraft={modelsYamlDraft}
    />
  );
  return <section className="grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] h-full min-h-0 min-w-0 max-[1050px]:h-auto" ref={sectionRef}>
    <div className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-fui-divider">
      {showModelDetail ? <>
        <BackNavigationButton onClick={leaveModel}>{t('models.editor.back')}</BackNavigationButton>
        <TabList aria-label={t('models.editor.sections')} selectedValue={modelDetailTab} onTabSelect={(_, data) => navigate({ tab, model: selectedUpstreamModelId, section: data.value as ModelDetailTab, view: 'list' })}>
          <Tab value="details">{t('models.editor.details')}</Tab>
          <Tab value="options">{t('models.editor.options')}</Tab>
        </TabList>
      </> : <TabList aria-label={t('upstreams.editor.tabs.label')} selectedValue={tab} onTabSelect={(_, data) => navigate({ tab: data.value as WorkspaceTab, model: null, section: 'details', view: requestedModelView === 'yaml' ? 'yaml' : 'list' })}>
        {sectioned && <Tab value="config">{t('upstreams.editor.tabs.config')}</Tab>}
        <Tab value="models">{t('upstreams.editor.tabs.models')}</Tab>
        <Tab value="options">{t('upstreams.editor.tabs.options')}</Tab>
      </TabList>}
    </div>
    {tab === 'config'
      ? <div className="pt-4"><Panel className="min-w-0" padding="flush">{configPane}</Panel></div>
      : <ScrollArea ref={workspaceScrollRef} axes="vertical" className="h-full min-h-0 max-[1050px]:h-auto" contentClassName={tab === 'models' && modelView === 'yaml' ? 'h-full min-w-0' : ''} noTabIndex>
          {tab === 'models' && modelView === 'yaml'
            ? <div className="pt-4 h-full min-h-0">{modelsWorkspace}</div>
            : <div className="pt-4">
                {tab === 'models' ? <div className="grid gap-4">
                  {errors.manualModels?.message && <Text className={dangerText} role="alert" size={200}>{t(errors.manualModels.message)}</Text>}
                  {modelsWorkspace}
                </div> : <Controller name="optionOverrides" render={({ field }) => <UpstreamOptionsEditor defaults={optionDefaults} modelProfiles={upstreamModelProfiles} readOnly={editLevel !== 'full'} scope="upstream" value={field.value} onChange={field.onChange} />} />}
              </div>}
        </ScrollArea>}
  </section>;
}

function ModelsWorkspace({ autoFetchEnabled, config, detailSection, discovered, editableModels, manual, modelSelection, modelsError, modelsLoading, onModelLocatorCommit, onModelSelectionChange, onOpenModel, onRefreshModels, onViewChange, onYamlDraftChange, optionDefaults, readOnly, record, revealValidation, selectedUpstreamModelId, view, YamlEditor, yamlDraft }: {
  autoFetchEnabled: boolean;
  config: UpstreamEditorValues['config'];
  detailSection: ModelDetailTab;
  discovered: UpstreamModelConfig[];
  // Catalog-level edit permission: the caller may set which listed models are
  // enabled and may refresh the catalog. Independent of the shape-based
  // restriction below, which is only about the provider owning the rows.
  editableModels: boolean;
  manual: UpstreamModelConfig[];
  modelSelection: ModelSelection | null;
  modelsError: ModelListingFailure | null;
  modelsLoading: boolean;
  onModelLocatorCommit: (upstreamModelId: string) => void;
  onRefreshModels: () => void;
  onModelSelectionChange: (selection: ModelSelection) => void;
  onOpenModel: (selection: ModelSelection | null) => void;
  onViewChange: (view: ModelView) => void;
  onYamlDraftChange: (draft: ModelsYamlDraft | null) => void;
  optionDefaults: UpstreamRecord['option_defaults'];
  // Shape-based read-only: this provider's catalog is owned by the upstream,
  // so rows cannot be added, removed, or edited structurally. Enabling or
  // disabling a listed model and refreshing the catalog are still edits the
  // caller may hold, so those follow editableModels.
  readOnly: boolean;
  record: UpstreamRecord;
  revealValidation: boolean;
  selectedUpstreamModelId: string | null;
  view: ModelView;
  YamlEditor: ModelsYamlEditorComponent | null;
  yamlDraft: ModelsYamlDraft | null;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const { control, setValue } = useFormContext<UpstreamEditorValues>();
  const { append, fields, remove, replace } = useFieldArray({ control, name: 'manualModels' });
  const disabled = useWatch({ control, name: 'disabledPublicModelIds' });
  const upstreamOptions = useWatch({ control, name: 'optionOverrides' });
  const deleteDialog = useDialogInvocation<ModelRow>();
  const [pendingManualUpstreamModelId, setPendingManualUpstreamModelId] = useState<string | null>(null);
  const [pendingManualConfig, setPendingManualConfig] = useState<UpstreamModelConfig | null>(null);
  const [search, setSearch] = useState('');
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const listLayout = useMediaQuery(MODEL_LIST_QUERY);
  const narrowItem = useNarrowListItemClass();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const showRemoteStatus = fetchesRemoteCatalog(record, config);
  const savedFetchesRemote = fetchesRemoteCatalog(record, record.config);
  const persisted = isPersisted(record);
  const canFetch = canFetchModelCatalog(record, config);
  const rows = useMemo<ModelRow[]>(() => {
    const visibleDiscovered = autoFetchEnabled ? discovered : [];
    const autoById = new Map(visibleDiscovered.map(item => [item.upstreamModelId, item]));
    const result: ModelRow[] = manual.map((item, index) => ({ key: `manual:${fields[index]?.id ?? `pending:${index}`}`, source: 'manual', config: item, manualIndex: index, hasAuto: autoById.has(item.upstreamModelId) }));
    const manualIds = new Set(manual.map(item => item.upstreamModelId));
    for (const item of visibleDiscovered) if (!manualIds.has(item.upstreamModelId)) result.push({ key: `auto:${item.upstreamModelId}`, source: 'auto', config: item, manualIndex: null, hasAuto: true });
    return result;
  }, [autoFetchEnabled, discovered, fields, manual]);
  const sessionRow = modelSelection
    ? rows.find(row => row.key === modelSelection.rowKey)
      ?? (modelSelection.manualIndex === null ? undefined : rows.find(row => row.manualIndex === modelSelection.manualIndex))
    : undefined;
  const selectedRow = sessionRow ?? rows.find(row => row.config.upstreamModelId === selectedUpstreamModelId) ?? null;
  const pendingManualRow: ModelRow | null = pendingManualConfig === null ? null : {
    key: 'pending-manual',
    source: 'manual',
    config: pendingManualConfig,
    manualIndex: manual.length - 1,
    hasAuto: true,
  };
  const activeDetailRow = selectedRow ?? pendingManualRow;
  const filtered = rows.filter(row => `${row.config.display_name ?? ''} ${publicModelId(row.config)} ${row.config.upstreamModelId}`.toLowerCase().includes(search.toLowerCase()));

  const setEnabled = (id: string, enabled: boolean) => setValue('disabledPublicModelIds', enabled ? disabled.filter(item => item !== id) : [...new Set([...disabled, id])], { shouldDirty: true });
  const addModel = () => {
    const manualIndex = manual.length;
    append({
      upstreamModelId: '',
      kind: 'generation',
      ...shapeForKind('generation', { endpoints: {} }, record.kind),
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
    });
    onOpenModel({ locator: '', manualIndex, rowKey: null });
  };
  useEffect(() => {
    if (view !== 'detail' || selectedUpstreamModelId === null || !activeDetailRow) return;
    if (modelSelection?.rowKey === activeDetailRow.key && modelSelection.manualIndex === activeDetailRow.manualIndex) return;
    onModelSelectionChange({ locator: selectedUpstreamModelId, manualIndex: activeDetailRow.manualIndex, rowKey: activeDetailRow.key });
  }, [activeDetailRow, modelSelection, onModelSelectionChange, selectedUpstreamModelId, view]);
  // A one-shot handoff, not synchronised state: the placeholder is dropped
  // once the row the pending manual model produced exists.
  const settledManualRow = pendingManualUpstreamModelId === null
    ? undefined
    : rows.find(row => row.source === 'manual' && row.config.upstreamModelId === pendingManualUpstreamModelId);
  if (settledManualRow) {
    setPendingManualUpstreamModelId(null);
    setPendingManualConfig(null);
  }

  const setModelSource = (row: ModelRow, source: 'auto' | 'manual') => {
    if (source === row.source || readOnly) return;
    if (source === 'manual' && row.source === 'auto') {
      setPendingManualUpstreamModelId(row.config.upstreamModelId);
      const manualConfig = structuredClone(row.config);
      // Provider-derived decision targets are displayed read-only; only
      // configurable upstreams accept an operator-authored decisionTarget.
      if (registration.decisionTarget?.mode !== 'configurable') {
        delete manualConfig.decisionTarget;
      }
      setPendingManualConfig(manualConfig);
      onModelSelectionChange({ locator: row.config.upstreamModelId, manualIndex: manual.length, rowKey: null });
      append(manualConfig);
      return;
    }
    if (source === 'auto' && row.manualIndex !== null && row.hasAuto) {
      onModelSelectionChange({ locator: row.config.upstreamModelId, manualIndex: null, rowKey: `auto:${row.config.upstreamModelId}` });
      remove(row.manualIndex);
    }
  };

  const deleteModel = (target: ModelRow & { manualIndex: number }) => {
    remove(target.manualIndex);
    if (selectedRow?.key === target.key) onOpenModel(null);
    deleteDialog.close();
  };

  const sourceLabel = (row: ModelRow) => t(`models.editor.${row.source}`);
  const openRow = (row: ModelRow) => onOpenModel({ locator: row.config.upstreamModelId, manualIndex: row.manualIndex, rowKey: row.key });
  const enabledSwitch = (row: ModelRow, id: string) => <Switch aria-label={t('models.editor.enabledFor', { name: row.config.display_name ?? id })} checked={!disabled.includes(id)} readOnly={!editableModels} onChange={(_, data) => setEnabled(id, data.checked)} />;
  const deleteButton = (row: ModelRow, id: string) => editableModels && !readOnly && row.manualIndex !== null && <TooltipIconButton danger icon={<DeleteRegular />} label={t('models.editor.deleteNamed', { name: row.config.display_name ?? id })} onClick={() => deleteDialog.open(row)} />;

  const deleteTarget = deleteDialog.invocation?.value;
  const manualDeleteTarget = deleteTarget?.manualIndex == null
    ? null
    : { ...deleteTarget, manualIndex: deleteTarget.manualIndex };
  // Every branch below returns this in the same position under a fragment, so
  // the view switch does not reparent it: a dialog hung off a branch's own
  // root unmounts in the same commit that asks it to close, leaving the exit
  // no frames to run in.
  const deleteConfirmation = manualDeleteTarget && <ConfirmDialog
    open={deleteDialog.isOpen}
    actionLabel={t('models.editor.deleteConfirm')}
    key={deleteDialog.invocation!.key}
    message={t('models.editor.deleteMessage', { name: manualDeleteTarget.config.display_name ?? publicModelId(manualDeleteTarget.config) })}
    onConfirm={() => deleteModel(manualDeleteTarget)}
    onOpenChange={open => { if (!open) deleteDialog.close(); }}
    title={t('models.editor.deleteTitle')}
  />;

  if (view === 'yaml' && YamlEditor !== null) {
    const baseline = yamlDraft?.baseline ?? serializeModels(manual);
    const text = yamlDraft?.text ?? baseline;
    // A failed apply keeps the text as the draft, so the message stays attached
    // to the buffer that produced it.
    const applyAndLeave = () => {
      if (yamlDraft !== null && yamlDraft.text !== yamlDraft.baseline) {
        const parsed = parseModels(yamlDraft.text, record.kind, t);
        if (!parsed.ok) {
          onYamlDraftChange({ baseline, text: yamlDraft.text, error: parsed.message });
          return;
        }
        if (canonicalJson(parsed.models) !== canonicalJson(manual)) {
          replace(parsed.models);
        }
      }
      onYamlDraftChange(null);
      onViewChange('list');
    };
    return <><div className="grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] h-full min-h-[480px] min-w-0 gap-3">
      <SectionHeader
        description={t('models.editor.yamlHint')}
        level={2}
        title={t('models.editor.yamlTitle')}
        actions={<Button icon={<CheckmarkCircleRegular />} onClick={applyAndLeave}>
          {t('models.editor.editWithUi')}
        </Button>}
      />
      <Panel className="h-full min-h-0 overflow-hidden" padding="flush">
        <YamlEditor
          value={text}
          onChange={value => onYamlDraftChange(value === baseline ? null : { baseline, text: value, error: null })}
        />
      </Panel>
      {yamlDraft?.error && <OutcomeMessageBar>{yamlDraft.error}</OutcomeMessageBar>}
    </div>{deleteConfirmation}</>;
  }

  if (view === 'detail' && activeDetailRow) return <><ModelDetail section={detailSection} row={activeDetailRow} readOnly={!editableModels || readOnly} revealValidation={revealValidation} onDelete={() => deleteDialog.open(activeDetailRow)} onSourceChange={source => setModelSource(activeDetailRow, source)} onUpstreamModelIdCommit={onModelLocatorCommit} onChange={value => {
    if (activeDetailRow.manualIndex === null) return;
    setValue(`manualModels.${activeDetailRow.manualIndex}`, value, {
      shouldDirty: true,
      shouldTouch: true,
    });
  }} record={record} upstreamOptions={upstreamOptions} optionDefaults={optionDefaults} />{deleteConfirmation}</>;

  const isFiltered = search.trim() !== '';
  const showRefresh = editableModels && showRemoteStatus && persisted;
  const showManualActions = editableModels && !readOnly;
  const refreshLabel = t(readOnly ? 'models.editor.refresh' : 'models.editor.refreshAuto');
  const persistedError = showRemoteStatus && persisted && savedFetchesRemote ? record.modelsCache.lastError : null;
  const activeError = showRemoteStatus && persisted ? modelsError : null;
  const emptyListText = t(isFiltered ? 'models.editor.noMatches' : 'models.editor.empty');
  const autoCount = rows.length - manual.length;
  const summary = (() => {
    if (isFiltered) return t('models.editor.summaryFiltered', { shown: filtered.length, count: rows.length });
    if (readOnly) return t('models.editor.summaryCount', { count: rows.length });
    if (!showRemoteStatus) return t('models.editor.summaryManual', { count: rows.length });
    return t('models.editor.summaryHybrid', { count: rows.length, manual: manual.length, auto: autoCount });
  })();

  const syncStatus = (() => {
    if (!showRemoteStatus) return null;
    if (!persisted || !savedFetchesRemote) {
      return <Text size={200}>{t(readOnly ? 'models.editor.syncPendingSave' : 'models.editor.syncAutoPendingSave')}</Text>;
    }
    const fetchedAt = record.modelsCache.fetchedAt;
    if (fetchedAt === null) {
      return <Text size={200}>{t(readOnly ? 'models.editor.syncNever' : 'models.editor.syncAutoNever')}</Text>;
    }
    return <Text className="tabular-nums" size={200}>
      <AdaptiveTime
        format={({ text }, now) => (
          now - fetchedAt < 10_000
            ? t(readOnly ? 'models.editor.syncNow' : 'models.editor.syncAutoNow')
            : t(readOnly ? 'models.editor.syncAt' : 'models.editor.syncAutoAt', { time: text })
        )}
        intervalMs={10_000}
        value={fetchedAt}
      />
    </Text>;
  })();

  const errorBanner = activeError !== null
    ? {
        copyKey: 'models-error',
        rawMessage: activeError.message,
        summary: activeError.upstreamResponse === null
          ? t('models.editor.listingFailedWithDetail', { message: modelErrorExcerpt(activeError.message, MODEL_ERROR_EDITOR_LENGTH) })
          : t('models.editor.listingFailed'),
        upstreamResponse: activeError.upstreamResponse,
      }
    : persistedError !== null
      ? {
          copyKey: 'cache-error',
          rawMessage: persistedError.message,
          summary: t('models.editor.backgroundListingFailed', {
            message: modelErrorExcerpt(persistedError.message, MODEL_ERROR_EDITOR_LENGTH),
            time: dateTime(persistedError.at, locale),
          }),
          upstreamResponse: null,
        }
      : null;

  return <><div className="grid grid-cols-[minmax(0,1fr)] gap-3 min-w-0">
    <div className="flex flex-wrap items-center gap-2 min-w-0">
      <Input
        aria-label={t('models.editor.search')}
        autoComplete="off"
        className="flex-[1_1_200px]"
        contentBefore={<SearchRegular />}
        onChange={(_, data) => setSearch(data.value)}
        placeholder={t('models.editor.search')}
        spellCheck={false}
        value={search}
      />
      {(showRefresh || showManualActions) && <div className="flex flex-wrap items-center gap-2 flex-none ml-auto max-w-full">
        {showRefresh && <ResourceListActions
          controlRow
          disabled={!canFetch}
          onRefresh={onRefreshModels}
          refreshLabel={refreshLabel}
          refreshing={modelsLoading}
        />}
        {showManualActions && <Button className={CONTROL_ROW_CLASS} icon={<CodeRegular />} onClick={() => onViewChange('yaml')}>{t('models.editor.editAsYaml')}</Button>}
        {showManualActions && <Button appearance="primary" className={CONTROL_ROW_CLASS} icon={<AddRegular />} onClick={addModel}>{t('models.editor.add')}</Button>}
      </div>}
    </div>
    {errorBanner !== null && (
      <OutcomeMessageBar intent="warning">
        <div className="flex min-w-0 flex-col gap-2 whitespace-normal">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <span className="min-w-0">{errorBanner.summary}</span>
            <TooltipIconButton
              className="flex-none"
              icon={copyOutcomeIcon(outcomeFor(errorBanner.copyKey))}
              label={copyLabel(outcomeFor(errorBanner.copyKey), t('models.editor.copyError'))}
              onClick={() => copy(errorBanner.rawMessage, errorBanner.copyKey)}
            />
          </div>
          {errorBanner.upstreamResponse !== null && (
            <ScrollArea
              axes="vertical"
              className="flex flex-col max-h-48 min-w-0 rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-stroke1 bg-fui-bg2 text-fui-base200 leading-[var(--lineHeightBase200)]"
              viewportClassName="flex-auto min-h-0"
            >
              <pre className="m-0 whitespace-pre-wrap break-all p-3">
                {`HTTP ${errorBanner.upstreamResponse.status}\n${errorBanner.upstreamResponse.headers.map(([name, value]) => `${name}: ${value}`).join('\n')}\n\n${modelErrorExcerpt(errorBanner.upstreamResponse.body, MODEL_ERROR_EDITOR_LENGTH)}`}
              </pre>
            </ScrollArea>
          )}
        </div>
      </OutcomeMessageBar>
    )}
    <ResourceListPanel rowHeight="56px">
      {listLayout ? filtered.length === 0
        ? <ResourceListEmptyState>{emptyListText}</ResourceListEmptyState>
        // The same rows in the same order as the table. The row opens its model,
        // which the table offers through the name and the edit action; the
        // controls inside keep their own clicks.
        : <List aria-label={t('models.editor.title')} navigationMode="composite">
            {filtered.map(row => {
              const id = publicModelId(row.config);
              return <ListItem aria-label={row.config.display_name ?? id} className={narrowItem.item} key={row.key} onAction={() => openRow(row)}>
                <div className="flex items-center gap-3 min-w-0 w-full">
                  <span className="flex-none" {...stopRowSelection}>{enabledSwitch(row, id)}</span>
                  <div className="grid gap-0.5 min-w-0 flex-1">
                    <Text block truncate size={300} wrap={false}>{row.config.display_name ?? id}</Text>
                    <span className="flex items-center gap-1 min-w-0" {...stopRowSelection}>
                      <code className="block min-w-0 truncate leading-[var(--lineHeightBase300)]">{id}</code>
                      <TooltipIconButton className="flex-none" icon={copyOutcomeIcon(outcomeFor(id))} label={copyLabel(outcomeFor(id), t('models.editor.copy'))} onClick={() => copy(id, id)} />
                    </span>
                    <div className="flex flex-wrap gap-x-3 text-fui-fg3">
                      <Text size={200}>{t(`models.editor.kindValue.${row.config.kind}`)}</Text>
                      <Text size={200}>{sourceLabel(row)}</Text>
                    </div>
                  </div>
                  <span className="flex flex-none items-center gap-1" {...stopRowSelection}>{deleteButton(row, id)}</span>
                  <ChevronRightRegular aria-hidden="true" className="flex-none text-fui-fg3" fontSize={16} />
                </div>
              </ListItem>;
            })}
          </List>
        : <ScrollArea axes="horizontal" className="min-w-0">
            <Table aria-label={t('models.editor.title')} className="w-full min-w-[688px]">
              <TableColumns widths={['80px', '25%', '112px', null, '80px', TABLE_ACTIONS_WIDTH]} />
              <TableHeader><TableRow><TableCentredHeader>{t('models.editor.enabled')}</TableCentredHeader><TableHeaderCell>{t('models.editor.name')}</TableHeaderCell><TableCentredHeader>{t('models.editor.kind')}</TableCentredHeader><TableHeaderCell>{t('models.editor.id')}</TableHeaderCell><TableCentredHeader>{t('models.editor.source')}</TableCentredHeader><TableActionsHeader /></TableRow></TableHeader>
              <TableBody>{filtered.length === 0 ? <TableRow><TableCell colSpan={6}><EmptyStateLine>{emptyListText}</EmptyStateLine></TableCell></TableRow> : filtered.map(row => {
                const id = publicModelId(row.config); return <TableRow className="h-14" key={row.key}>
                  <TableCentredCell>{enabledSwitch(row, id)}</TableCentredCell>
                  <TableCell className="overflow-x-clip">
                    <TruncationTooltip content={row.config.display_name ?? id} relationship="label">
                      {measureRef => <RowTitleButton onClick={() => openRow(row)} ref={measureRef}>
                        {row.config.display_name ?? id}
                      </RowTitleButton>}
                    </TruncationTooltip>
                  </TableCell>
                  <TableCentredCell>{t(`models.editor.kindValue.${row.config.kind}`)}</TableCentredCell>
                  <TableCell className="overflow-x-clip"><span className="flex items-center gap-1 min-w-0 max-w-full"><TruncationTooltip content={id} relationship="label">{measureRef => <code className="winui-focus-rect block min-w-0 max-w-[calc(100%-36px)] truncate leading-[var(--lineHeightBase300)]" ref={measureRef} tabIndex={0}>{id}</code>}</TruncationTooltip><TooltipIconButton className="flex-none" icon={copyOutcomeIcon(outcomeFor(id))} label={copyLabel(outcomeFor(id), t('models.editor.copy'))} onClick={() => copy(id, id)} /></span></TableCell>
                  <TableCentredCell>{sourceLabel(row)}</TableCentredCell>
                  <TableCell><TableActions><TooltipIconButton icon={<EditRegular />} label={t('models.editor.editNamed', { name: row.config.display_name ?? id })} onClick={() => openRow(row)} />{deleteButton(row, id)}</TableActions></TableCell>
                </TableRow>;
              })}</TableBody>
            </Table>
          </ScrollArea>}
    </ResourceListPanel>
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1 text-fui-fg2">
      <Text className="tabular-nums" size={200}>{summary}</Text>
      {syncStatus}
    </div>
  </div>{deleteConfirmation}</>;
}
