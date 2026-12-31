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
interface ScopedModelSelection {
  locator: string;
  nextLocator?: string | undefined;
  opening?: boolean | undefined;
  target: string | number;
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
  const locale = useLocale();
  const registration = useRequiredUpstreamWebRegistration(record.kind);
  const dangerText = useDangerTextClass();
  const { control, formState: { errors, submitCount }, getValues, setValue } = useFormContext<UpstreamEditorValues>();
  const { append, fields, remove, replace } = useFieldArray({ control, name: 'manualModels' });
  const [editedConfig, watchedManualModels, disabled, upstreamOptions] = useWatch({
    control,
    name: ['config', 'manualModels', 'disabledPublicModelIds', 'optionOverrides'],
  });
  const manual = fields.length === watchedManualModels.length ? watchedManualModels : getValues('manualModels');
  const optionDefaults = record.option_defaults === null ? null : (registration.optionDefaultsForConfig?.(editedConfig, record.option_defaults) ?? record.option_defaults);
  const autoFetchEnabled = isPluginConfigReadOnly(record) || registration.autoFetchEnabled?.(editedConfig) !== false;
  const rows = useMemo<ModelRow[]>(() => {
    const visibleDiscovered = autoFetchEnabled ? discovered : [];
    const autoIds = new Set(visibleDiscovered.map(item => item.upstreamModelId));
    const manualIds = new Set(manual.map(item => item.upstreamModelId));
    return [
      ...manual.map((config, index) => ({
        key: `manual:${fields[index]?.id ?? index}`,
        source: 'manual' as const,
        config,
        manualIndex: index,
        hasAuto: autoIds.has(config.upstreamModelId),
      })),
      ...visibleDiscovered
        .filter(config => !manualIds.has(config.upstreamModelId))
        .map(config => ({
          key: `auto:${config.upstreamModelId}`,
          source: 'auto' as const,
          config,
          manualIndex: null,
          hasAuto: true,
        })),
    ];
  }, [autoFetchEnabled, discovered, fields, manual]);
  const upstreamModelProfiles = useMemo<readonly ModelOptionProfile[]>(() => {
    if (rows.length > 0) return rows.map(row => row.config);
    if (isPluginConfigReadOnly(record) || registration.defaultEndpointsForConfig === undefined) return [];
    const defaultEndpoints = registration.defaultEndpointsForConfig(editedConfig);
    return [{ kind: kindForEndpoints(defaultEndpoints), endpoints: defaultEndpoints }];
  }, [editedConfig, record, registration, rows]);
  const [params, setParams] = useSearchParams();
  const rewrite = useEntryRewrite();
  // Scoped to the URL `model` locator that selected it so same-path history
  // transitions (Back/Forward or direct `?model=` updates) resolve the incoming
  // locator on first render instead of painting the previous row's detail,
  // while keeping stable row identity across live renames, duplicates, adds,
  // source promotions, and detail section switches.
  const [selection, setSelection] = useState<ScopedModelSelection | null>(null);
  const [modelValidationAttempted, setModelValidationAttempted] = useState(false);
  const [YamlEditor, setYamlEditor] = useState<ModelsYamlEditorComponent | null>(() => loadedModelsYamlEditor);
  const [search, setSearch] = useState('');
  const deleteDialog = useDialogInvocation<ModelRow & { manualIndex: number }>();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const listLayout = useMediaQuery(MODEL_LIST_QUERY);
  const narrowItem = useNarrowListItemClass();
  const transitionTokenRef = useRef(0);
  const workspaceScrollRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const sectioned = configPane !== undefined;

  const tab = workspaceTab(params, sectioned);
  const selectedUpstreamModelId = params.get(MODEL_PARAM);
  const editableCatalog = manualModelsSupported(record, registration);
  const editableModels = modelsEditable(editLevel);
  const requestedModelView: ModelView = selectedUpstreamModelId !== null
    ? 'detail'
    : params.get(VIEW_PARAM) === 'yaml' && editableCatalog && editableModels ? 'yaml' : 'list';
  const resolvedYamlEditor = YamlEditor ?? loadedModelsYamlEditor;
  const modelView: ModelView = requestedModelView === 'yaml' && resolvedYamlEditor === null ? 'list' : requestedModelView;
  const modelDetailTab: ModelDetailTab = params.get(SECTION_PARAM) === 'options' ? 'options' : 'details';
  const showModelDetail = modelView === 'detail';

  const activeSelection = selection !== null && (
    selection.locator === selectedUpstreamModelId
    || selection.nextLocator === selectedUpstreamModelId
  )
    ? selection.target
    : null;
  const selectedRow = selectedUpstreamModelId === null
    ? null
    : (typeof activeSelection === 'string'
        ? rows.find(row => row.key === activeSelection)
        : typeof activeSelection === 'number'
          ? rows[activeSelection]
          : undefined)
      ?? rows.find(row => row.config.upstreamModelId === selectedUpstreamModelId)
      ?? null;

  if (selectedUpstreamModelId === null) {
    if (selection !== null && !selection.opening) setSelection(null);
  } else if (
    selectedRow !== null
    && (
      selection?.opening === true
      || (selection?.locator !== selectedUpstreamModelId && selection?.nextLocator !== selectedUpstreamModelId)
      || selection.target !== selectedRow.key
      || (selection.nextLocator === selectedUpstreamModelId && selection.locator !== selectedUpstreamModelId)
    )
  ) {
    setSelection({ locator: selectedUpstreamModelId, target: selectedRow.key });
  }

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
  const openModel = (nextSelection: string | number | null, locator: string | null) => {
    setSelection(locator === null || nextSelection === null ? null : { locator, opening: true, target: nextSelection });
    setModelValidationAttempted(false);
    navigate({ tab, model: locator, section: 'details', view: 'list' });
  };
  const leaveModel = () => {
    if (selectedRow?.manualIndex !== null && selectedRow !== null && modelValidationIssues(selectedRow.config, record.kind).length > 0) {
      setModelValidationAttempted(true);
      return;
    }
    openModel(null, null);
  };
  const commitModelLocator = (upstreamModelId: string) => {
    if (selectedUpstreamModelId !== null && upstreamModelId !== selectedUpstreamModelId) {
      if (selectedRow !== null) {
        setSelection({
          locator: selectedUpstreamModelId,
          nextLocator: upstreamModelId,
          target: selectedRow.key,
        });
      }
      navigate({ tab, model: upstreamModelId, section: modelDetailTab, view: 'list' });
    }
  };
  useLayoutEffect(() => {
    workspaceScrollRef.current?.scrollTo({ left: 0, top: 0 });
    // Sectioned, the page scrolls instead, and a section opened from far down
    // the previous one would otherwise open at that depth.
    const section = sectionRef.current;
    if (sectioned && section && section.getBoundingClientRect().top < 0) section.scrollIntoView({ block: 'start' });
  }, [modelDetailTab, modelView, sectioned, tab]);

  const readOnlyCatalog = !editableCatalog;
  const showRemoteStatus = fetchesRemoteCatalog(record, editedConfig);
  const savedFetchesRemote = fetchesRemoteCatalog(record, record.config);
  const persisted = isPersisted(record);
  const canFetch = canFetchModelCatalog(record, editedConfig);
  const query = search.toLowerCase();
  const filtered = rows.filter(row => `${row.config.display_name ?? ''} ${publicModelId(row.config)} ${row.config.upstreamModelId}`.toLowerCase().includes(query));

  const setEnabled = (id: string, enabled: boolean) => setValue('disabledPublicModelIds', enabled ? disabled.filter(item => item !== id) : [...new Set([...disabled, id])], { shouldDirty: true });
  const addModel = () => {
    const manualIndex = fields.length;
    append({
      upstreamModelId: '',
      kind: 'generation',
      ...shapeForKind('generation', { endpoints: {} }, record.kind),
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
    });
    openModel(manualIndex, '');
  };

  const setModelSource = (row: ModelRow, source: 'auto' | 'manual') => {
    if (source === row.source || readOnlyCatalog) return;
    if (source === 'manual' && row.source === 'auto') {
      const manualConfig = structuredClone(row.config);
      // Provider-derived decision targets are displayed read-only; only
      // configurable upstreams accept an operator-authored decisionTarget.
      if (registration.decisionTarget?.mode !== 'configurable') {
        delete manualConfig.decisionTarget;
      }
      if (selectedUpstreamModelId !== null) {
        setSelection({ locator: selectedUpstreamModelId, target: fields.length });
      }
      append(manualConfig);
      return;
    }
    if (source === 'auto' && row.manualIndex !== null && row.hasAuto) {
      if (selectedUpstreamModelId !== null) {
        setSelection({ locator: selectedUpstreamModelId, target: `auto:${row.config.upstreamModelId}` });
      }
      remove(row.manualIndex);
    }
  };

  const deleteModel = (target: ModelRow & { manualIndex: number }) => {
    remove(target.manualIndex);
    if (selectedRow?.key === target.key) openModel(null, null);
    deleteDialog.close();
  };

  const openRow = (row: ModelRow) => openModel(row.key, row.config.upstreamModelId);
  const enabledSwitch = (name: string, id: string) => (
    <Switch aria-label={t('models.editor.enabledFor', { name })} checked={!disabled.includes(id)} readOnly={!editableModels} onChange={(_, data) => setEnabled(id, data.checked)} />
  );
  const copyIdButton = (id: string) => (
    <TooltipIconButton className="flex-none" icon={copyOutcomeIcon(outcomeFor(id))} label={copyLabel(outcomeFor(id), t('models.editor.copy'))} onClick={() => copy(id, id)} />
  );
  const deleteButton = (row: ModelRow, name: string) => (
    editableModels && !readOnlyCatalog && row.manualIndex !== null && (
      <TooltipIconButton danger icon={<DeleteRegular />} label={t('models.editor.deleteNamed', { name })} onClick={() => deleteDialog.open({ ...row, manualIndex: row.manualIndex! })} />
    )
  );

  const manualDeleteTarget = deleteDialog.invocation?.value ?? null;
  const deleteConfirmation = manualDeleteTarget && <ConfirmDialog
    open={deleteDialog.isOpen}
    actionLabel={t('models.editor.deleteConfirm')}
    key={deleteDialog.invocation!.key}
    message={t('models.editor.deleteMessage', { name: manualDeleteTarget.config.display_name ?? publicModelId(manualDeleteTarget.config) })}
    onConfirm={() => deleteModel(manualDeleteTarget)}
    onOpenChange={open => { if (!open) deleteDialog.close(); }}
    title={t('models.editor.deleteTitle')}
  />;

  const renderModelsContent = (): ReactNode => {
    if (modelView === 'yaml' && resolvedYamlEditor !== null) {
      const ResolvedYamlEditor = resolvedYamlEditor;
      const baseline = modelsYamlDraft?.baseline ?? serializeModels(manual);
      const text = modelsYamlDraft?.text ?? baseline;
      const applyAndLeave = () => {
        if (modelsYamlDraft !== null && modelsYamlDraft.text !== modelsYamlDraft.baseline) {
          const parsed = parseModels(modelsYamlDraft.text, record.kind, t);
          if (!parsed.ok) {
            onModelsYamlDraftChange({ baseline, text: modelsYamlDraft.text, error: parsed.message });
            return;
          }
          if (canonicalJson(parsed.models) !== canonicalJson(manual)) {
            replace(parsed.models);
          }
        }
        onModelsYamlDraftChange(null);
        changeModelView('list');
      };
      return <div className="grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] h-full min-h-[480px] min-w-0 gap-3">
        <SectionHeader
          description={t('models.editor.yamlHint')}
          level={2}
          title={t('models.editor.yamlTitle')}
          actions={<Button icon={<CheckmarkCircleRegular />} onClick={applyAndLeave}>
            {t('models.editor.editWithUi')}
          </Button>}
        />
        <Panel className="h-full min-h-0 overflow-hidden" padding="flush">
          <ResolvedYamlEditor
            value={text}
            onChange={value => onModelsYamlDraftChange(value === baseline ? null : { baseline, text: value, error: null })}
          />
        </Panel>
        {modelsYamlDraft?.error && <OutcomeMessageBar>{modelsYamlDraft.error}</OutcomeMessageBar>}
      </div>;
    }

    if (modelView === 'detail' && selectedRow !== null) {
      return <ModelDetail
        key={selectedRow.key}
        section={modelDetailTab}
        row={selectedRow}
        readOnly={!editableModels || readOnlyCatalog}
        revealValidation={modelValidationAttempted || submitCount > 0}
        onDelete={() => selectedRow.manualIndex !== null && deleteDialog.open({ ...selectedRow, manualIndex: selectedRow.manualIndex })}
        onSourceChange={source => setModelSource(selectedRow, source)}
        onUpstreamModelIdCommit={commitModelLocator}
        onChange={value => {
          if (selectedRow.manualIndex === null) return;
          setValue(`manualModels.${selectedRow.manualIndex}`, value, {
            shouldDirty: true,
            shouldTouch: true,
          });
        }}
        record={record}
        upstreamOptions={upstreamOptions}
        optionDefaults={optionDefaults}
      />;
    }

    const isFiltered = search.trim() !== '';
    const showRefresh = editableModels && showRemoteStatus && persisted;
    const showManualActions = editableModels && !readOnlyCatalog;
    const persistedError = showRemoteStatus && persisted && savedFetchesRemote ? record.modelsCache.lastError : null;
    const activeError = showRemoteStatus && persisted ? modelsError : null;
    const emptyListText = t(isFiltered ? 'models.editor.noMatches' : 'models.editor.empty');
    const summary = (() => {
      if (isFiltered) return t('models.editor.summaryFiltered', { shown: filtered.length, count: rows.length });
      if (readOnlyCatalog) return t('models.editor.summaryCount', { count: rows.length });
      if (!showRemoteStatus) return t('models.editor.summaryManual', { count: rows.length });
      return t('models.editor.summaryHybrid', { count: rows.length, manual: manual.length, auto: rows.length - manual.length });
    })();

    const syncPrefix = readOnlyCatalog ? 'models.editor.sync' : 'models.editor.syncAuto';
    const fetchedAt = record.modelsCache.fetchedAt;
    const syncStatus = (() => {
      if (!showRemoteStatus) return null;
      if (!persisted || !savedFetchesRemote) return <Text size={200}>{t(`${syncPrefix}PendingSave`)}</Text>;
      if (fetchedAt === null) return <Text size={200}>{t(`${syncPrefix}Never`)}</Text>;
      return <Text className="tabular-nums" size={200}>
        <AdaptiveTime
          format={({ text }, now) => (
            now - fetchedAt < 10_000
              ? t(`${syncPrefix}Now`)
              : t(`${syncPrefix}At`, { time: text })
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

    return <div className="grid grid-cols-[minmax(0,1fr)] gap-3 min-w-0">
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
            refreshLabel={t(readOnlyCatalog ? 'models.editor.refresh' : 'models.editor.refreshAuto')}
            refreshing={modelsLoading}
          />}
          {showManualActions && <Button className={CONTROL_ROW_CLASS} icon={<CodeRegular />} onClick={() => changeModelView('yaml')}>{t('models.editor.editAsYaml')}</Button>}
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
          : <List aria-label={t('models.editor.title')} navigationMode="composite">
              {filtered.map(row => {
                const id = publicModelId(row.config);
                const name = row.config.display_name ?? id;
                return <ListItem aria-label={name} className={narrowItem.item} key={row.key} onAction={() => openRow(row)}>
                  <div className="flex items-center gap-3 min-w-0 w-full">
                    <span className="flex-none" {...stopRowSelection}>{enabledSwitch(name, id)}</span>
                    <div className="grid gap-0.5 min-w-0 flex-1">
                      <Text block truncate size={300} wrap={false}>{name}</Text>
                      <span className="flex items-center gap-1 min-w-0" {...stopRowSelection}>
                        <code className="block min-w-0 truncate leading-[var(--lineHeightBase300)]">{id}</code>
                        {copyIdButton(id)}
                      </span>
                      <div className="flex flex-wrap gap-x-3 text-fui-fg3">
                        <Text size={200}>{t(`models.editor.kindValue.${row.config.kind}`)}</Text>
                        <Text size={200}>{t(`models.editor.${row.source}`)}</Text>
                      </div>
                    </div>
                    <span className="flex flex-none items-center gap-1" {...stopRowSelection}>{deleteButton(row, name)}</span>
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
                  const id = publicModelId(row.config);
                  const name = row.config.display_name ?? id;
                  return <TableRow className="h-14" key={row.key}>
                    <TableCentredCell>{enabledSwitch(name, id)}</TableCentredCell>
                    <TableCell className="overflow-x-clip">
                      <TruncationTooltip content={name} relationship="label">
                        {measureRef => <RowTitleButton onClick={() => openRow(row)} ref={measureRef}>{name}</RowTitleButton>}
                      </TruncationTooltip>
                    </TableCell>
                    <TableCentredCell>{t(`models.editor.kindValue.${row.config.kind}`)}</TableCentredCell>
                    <TableCell className="overflow-x-clip">
                      <span className="flex items-center gap-1 min-w-0 max-w-full">
                        <TruncationTooltip content={id} relationship="label">
                          {measureRef => <code className="winui-focus-rect block min-w-0 max-w-[calc(100%-36px)] truncate leading-[var(--lineHeightBase300)]" ref={measureRef} tabIndex={0}>{id}</code>}
                        </TruncationTooltip>
                        {copyIdButton(id)}
                      </span>
                    </TableCell>
                    <TableCentredCell>{t(`models.editor.${row.source}`)}</TableCentredCell>
                    <TableCell>
                      <TableActions>
                        <TooltipIconButton icon={<EditRegular />} label={t('models.editor.editNamed', { name })} onClick={() => openRow(row)} />
                        {deleteButton(row, name)}
                      </TableActions>
                    </TableCell>
                  </TableRow>;
                })}</TableBody>
              </Table>
            </ScrollArea>}
      </ResourceListPanel>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1 text-fui-fg2">
        <Text className="tabular-nums" size={200}>{summary}</Text>
        {syncStatus}
      </div>
    </div>;
  };

  return <section className="grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] h-full min-h-0 min-w-0 max-[1050px]:h-auto" ref={sectionRef}>
    <div className="flex flex-wrap items-center gap-2 border-0 border-b border-solid border-fui-divider">
      {showModelDetail ? <>
        <BackNavigationButton onClick={leaveModel}>{t('models.editor.back')}</BackNavigationButton>
        <TabList aria-label={t('models.editor.sections')} selectedValue={modelDetailTab} onTabSelect={(_, data) => navigate({ tab, model: selectedUpstreamModelId, section: data.value as ModelDetailTab, view: 'list' })}>
          <Tab value="details">{t('models.editor.details')}</Tab>
          <Tab value="options">{t('models.editor.options')}</Tab>
        </TabList>
      </> : <TabList aria-label={t('upstreams.editor.tabs.label')} selectedValue={tab} onTabSelect={(_, data) => {
        setSelection(null);
        navigate({ tab: data.value as WorkspaceTab, model: null, section: 'details', view: requestedModelView === 'yaml' ? 'yaml' : 'list' });
      }}>
        {sectioned && <Tab value="config">{t('upstreams.editor.tabs.config')}</Tab>}
        <Tab value="models">{t('upstreams.editor.tabs.models')}</Tab>
        <Tab value="options">{t('upstreams.editor.tabs.options')}</Tab>
      </TabList>}
    </div>
    {tab === 'config'
      ? <div className="pt-4"><Panel className="min-w-0" padding="flush">{configPane}</Panel></div>
      : <ScrollArea ref={workspaceScrollRef} axes="vertical" className="h-full min-h-0 max-[1050px]:h-auto" contentClassName={tab === 'models' && modelView === 'yaml' ? 'h-full min-w-0' : ''} noTabIndex>
          {tab === 'models' && modelView === 'yaml'
            ? <div className="pt-4 h-full min-h-0">{renderModelsContent()}</div>
            : <div className="pt-4">
                {tab === 'models' ? <div className="grid gap-4">
                  {errors.manualModels?.message && <Text className={dangerText} role="alert" size={200}>{t(errors.manualModels.message)}</Text>}
                  {renderModelsContent()}
                </div> : <Controller name="optionOverrides" render={({ field }) => <UpstreamOptionsEditor defaults={optionDefaults} modelProfiles={upstreamModelProfiles} readOnly={editLevel !== 'full'} scope="upstream" value={field.value} onChange={field.onChange} />} />}
              </div>}
        </ScrollArea>}
    {deleteConfirmation}
  </section>;
}
