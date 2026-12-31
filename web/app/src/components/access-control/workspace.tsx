import { AddRegular, ChevronLeftRegular, ChevronRightRegular, SearchRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigation, useSearchParams } from 'react-router';

import { api, callApi } from '../../api/client';
import type { AccessRecord } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { loadPermissionsData, type PermissionsData } from './data';
import { normalizeFilters } from './filters';
import { orderedRecords, recordSegments, reorderModelRecords } from './order';
import { PrincipalPicker } from './principal';
import { findPrincipal, principalKey } from './principals';
import { AccessRecordDialog } from './record-dialog';
import { permissionSearchText, selectPermissionRules } from './resolution';
import { RulesTable } from './rules-table';
import { ScopeEditor, type ScopeExpressionData } from './scope-expression';
import type { AccessPrincipal, AccessScope } from '@floway-dev/gateway-access-control';
import { EmptyState, Input, OutcomeMessageBar, PageHeader, ResourceListActions, ResourceListPanel, SwitchSetting, TooltipIconButton, useDialogInvocation, useOutcomeToasts, useRefresh } from '@floway-dev/web-ui';
import { Button, Field, Text } from '@floway-dev/web-winui';

const PAGE_SIZE = 20;

export function PermissionsWorkspace({ admin, initial }: { admin: boolean; initial: PermissionsData }) {
  const { t, i18n } = useTranslation();
  const toasts = useOutcomeToasts();
  const [data, setData] = useState(initial);
  const [error, setError] = useState(initial.error);
  const [mutation, setMutation] = useState<'reorder' | 'remove' | null>(null);
  const [scopeEditorState, setScopeEditorState] = useState({ revision: 0, invalidScope: false });
  const [committedParams, setParams] = useSearchParams();
  const location = useLocation();
  const navigation = useNavigation();
  // The loading destination keeps native controls current before URL commit.
  // https://reactrouter.com/api/hooks/useNavigation#navigationlocation
  const pendingSearch = navigation.location?.pathname === location.pathname ? navigation.location.search : null;
  const { params, principal, scope, invalidScope } = useMemo(
    () => normalizeFilters(pendingSearch === null ? committedParams : new URLSearchParams(pendingSearch)),
    [committedParams, pendingSearch],
  );
  if (scopeEditorState.invalidScope !== invalidScope) {
    setScopeEditorState({ invalidScope, revision: scopeEditorState.revision + (invalidScope ? 1 : 0) });
  }
  const editor = useDialogInvocation<{ record?: AccessRecord; principal?: AccessPrincipal; scope?: AccessScope }>();
  const { cancel, refresh, refreshInBackground, backgroundRefreshing, refreshing } = useRefresh(async signal => {
    const next = await loadPermissionsData(data, signal);
    if (!signal.aborted) { setData(next); setError(next.error); }
  });
  const query = params.get('q') ?? '';
  const scopeData = useMemo<ScopeExpressionData>(() => ({
    users: data.directory?.users ?? [], groups: data.directory?.groups ?? [],
    models: data.models ?? [], upstreams: data.upstreams ?? [],
  }), [data]);
  const principalData = useMemo<ScopeExpressionData>(() => ({
    ...scopeData,
    users: scopeData.users.filter(user => data.directory?.principalUserIds.includes(user.id)),
    groups: scopeData.groups.filter(group => data.directory?.principalGroupIds.includes(group.id)),
  }), [data.directory, scopeData]);
  const effectiveUnavailable = principal === null || scope === null || scope.kind === 'self';
  const showEffective = !effectiveUnavailable && params.get('effective') === 'true';

  useEffect(() => {
    if (navigation.location !== undefined) return;
    const normalized = normalizeFilters(committedParams);
    if (!admin && principal !== null && normalized.params.has('principal') && !findPrincipal(principal, principalData)) {
      normalized.params.delete('principal');
      normalized.params.delete('effective');
    }
    if (normalized.params.toString() !== committedParams.toString()) {
      setParams(normalized.params, { replace: true, state: location.state });
    }
  }, [admin, committedParams, location.state, navigation.location, principal, principalData, setParams]);

  const updateParams = (change: (next: URLSearchParams) => void, replace = false) => {
    const next = new URLSearchParams(params);
    if (effectiveUnavailable) next.delete('effective');
    change(next);
    setParams(normalizeFilters(next).params, { replace, flushSync: true, ...(replace ? { state: location.state } : {}) });
  };
  const setParam = (name: string, value: string | null, replace = false) => updateParams(next => {
    if (value === null) next.delete(name); else next.set(name, value);
    next.delete('page');
  }, replace);
  const selectScope = (nextScope: AccessScope | null) => setParam('scope', nextScope === null ? null : JSON.stringify(nextScope));

  const loaded = data.records !== null && data.directory !== null && data.models !== null && data.upstreams !== null;
  const busy = refreshing || mutation !== null;
  const search = params.toString();
  const view = useMemo(() => {
    const selection = selectPermissionRules({ records: data.records ?? [], principal, scope, showEffective, data: scopeData });
    const needle = query.trim().toLowerCase();
    const filtered = needle ? selection.records.filter(record => permissionSearchText(record, scopeData, t).includes(needle)) : selection.records;
    const viewParams = new URLSearchParams(search);
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    const requestedPage = Number(viewParams.get('page') ?? 1);
    const page = Number.isInteger(requestedPage) && requestedPage > 0 ? Math.min(requestedPage, totalPages) : 1;
    return { records: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), decisions: selection.decisions, data: scopeData, params: viewParams, page, totalPages, total: filtered.length, empty: data.records?.length === 0 };
  }, [data.records, principal, query, scope, scopeData, search, showEffective, t]);
  const snapshot = { view, source: { data, search, language: i18n.language } };
  const [displayed, setDisplayed] = useState<typeof snapshot | null>(loaded ? snapshot : null);
  // Keep the displayed table in place while a foreground or background refresh
  // is in flight, replacing it once fresh data arrives.
  if (loaded && !refreshing && (displayed?.source.data !== data || displayed?.source.search !== search || displayed?.source.language !== i18n.language)) {
    setDisplayed(snapshot);
  }
  const results = (refreshing || backgroundRefreshing) && displayed !== null ? displayed.view : view;
  const administrator = showEffective && principal?.kind === 'user' && scopeData.users.some(user => user.id === principal.id && user.isAdmin);
  const create = () => editor.open({ ...(principal ? { principal } : {}), ...(scope ? { scope } : {}) });

  const reorder = async (ids: number[], from: number, to: number) => {
    const currentRecords = data.records ?? [];
    const findSegmentIds = (list: readonly AccessRecord[]) =>
      recordSegments(list).find(segment => segment.records.some(record => record.id === ids[0]))?.records.map(record => record.id) ?? [];
    const expectedIds = findSegmentIds(currentRecords);
    const nextIds = findSegmentIds(reorderModelRecords(currentRecords, ids, from, to));
    setMutation('reorder');
    const result = await callApi(() => api.api['access-records'].reorder.$post({ json: { expectedIds, ids: nextIds } }));
    if (result.error) throw new Error(result.error.message, { cause: result.error });
    return result.data.records;
  };
  const commitReorder = useCallback((records: AccessRecord[]) => {
    const updated = new Map(records.map(record => [record.id, record]));
    setData(current => current.records === null ? current : ({ ...current, records: current.records.map(record => updated.get(record.id) ?? record) }));
    // A settled drop keeps its acknowledged order while effective values reload.
    setDisplayed(current => current && {
      ...current,
      view: {
        ...current.view,
        records: orderedRecords(current.view.records.map(record => {
          const acknowledged = updated.get(record.id);
          return acknowledged ? { ...record, sortOrder: acknowledged.sortOrder } : record;
        })),
      },
    });
    setMutation(null);
  }, []);
  const rejectReorder = async (cause: unknown) => {
    await refresh();
    setError(cause instanceof Error ? cause.message : String(cause));
    setMutation(null);
  };
  const remove = async (record: AccessRecord): Promise<string | null> => {
    setMutation('remove');
    try {
      const handle = toasts.start(t('permissions.toast.delete.pending'));
      const result = await callApi(() => api.api['access-records'][':id'].$delete({ param: { id: String(record.id) } }));
      if (result.error) { handle.settle(); return result.error.message; }
      handle.succeed(t('permissions.toast.delete.success'));
      // Apply the acknowledged removal directly without waiting for a full
      // permissions + upstream model catalogue re-read; drop any stale read.
      cancel();
      setData(current => current.records === null ? current : { ...current, records: current.records.filter(candidate => candidate.id !== record.id) });
      setDisplayed(null);
      return null;
    } finally {
      setMutation(null);
    }
  };

  return <section aria-busy={busy} className="dashboard-page">
    <PageHeader
      actions={<ResourceListActions disabled={mutation !== null} onRefresh={() => void refresh()} refreshLabel={t('permissions.actions.refresh')} refreshing={refreshing} />}
      title={t('permissions.title')}
    />
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    <div className="flex items-end gap-3 flex-wrap" data-permission-filters="">
      <Field className="w-[240px] max-w-full" label={t('permissions.fields.principal')}><PrincipalPicker
        clearable={principal !== null}
        data={principalData} disabled={!loaded} includeAll label={t('permissions.fields.principal')}
        onChange={next => setParam('principal', next === null ? null : principalKey(next))} value={principal}
      /></Field>
      <div className="flex flex-wrap items-end gap-3 flex-[1_1_auto] min-w-0 max-w-full">
        <Field className="w-max min-w-0 max-w-full" label={t('permissions.fields.scope')}>
          <ScopeEditor data={scopeData} key={scopeEditorState.revision} onChange={selectScope} purpose="filter" readOnly={!loaded} value={scope} />
        </Field>
        <div className="min-h-[34px] flex items-center flex-none"><SwitchSetting
          checked={showEffective}
          disabled={effectiveUnavailable || !loaded}
          label={t('permissions.effective.label')}
          onChange={checked => setParam('effective', checked ? 'true' : null)}
          description={<div className="grid gap-3 max-w-[420px]">
            <p className="m-0"><strong>{t('permissions.effective.checked')}</strong>{' '}{t('permissions.effective.checkedDescription')}</p>
            <p className="m-0"><strong>{t('permissions.effective.unchecked')}</strong>{' '}{t('permissions.effective.uncheckedDescription')}</p>
          </div>}
        /></div>
      </div>
      <div className="flex items-center gap-2 max-w-full ml-auto">
        <Input aria-label={t('permissions.search')} autoComplete="off" className="w-[220px]" contentBefore={<SearchRegular />} onChange={(_, event) => setParam('q', event.value || null, true)} placeholder={t('permissions.search')} spellCheck={false} value={query} />
        {admin && <Button appearance="primary" className="flex-none whitespace-nowrap" disabled={!loaded || busy} icon={<AddRegular />} onClick={create}>{t('permissions.actions.add')}</Button>}
      </div>
    </div>
    {administrator && <OutcomeMessageBar intent="info">{t('permissions.administratorBypass')}</OutcomeMessageBar>}
    {!loaded ? <EmptyState title={t('common.errors.viewUnavailable')} /> : <>
      <ResourceListPanel>
        {results.records.length === 0 ? <EmptyState
          action={results.empty ? admin ? <Button appearance="primary" disabled={busy} icon={<AddRegular />} onClick={create}>{t('permissions.actions.add')}</Button> : null : <Button disabled={busy} onClick={() => updateParams(next => { for (const key of ['q', 'principal', 'scope', 'effective', 'page']) next.delete(key); })}>{t('permissions.actions.clearFilters')}</Button>}
          title={t(results.empty ? 'permissions.empty' : 'permissions.noMatches')}
        /> : <RulesTable admin={admin} busy={busy} data={results.data} decisions={results.decisions} onEdit={record => editor.open({ record })} onRemove={remove} onReorder={reorder} onReordered={commitReorder} onReorderError={rejectReorder} onScopeSelect={nextScope => { setScopeEditorState(current => ({ ...current, revision: current.revision + 1 })); selectScope(nextScope); }} params={results.params} records={results.records} />}
      </ResourceListPanel>
      {results.totalPages > 1 && <div className="flex items-center justify-end gap-3">
        <Text className="text-fui-fg2" size={200}>{t('permissions.pagination.range', { from: (results.page - 1) * PAGE_SIZE + 1, to: Math.min(results.page * PAGE_SIZE, results.total), total: results.total })}</Text>
        <TooltipIconButton disabled={busy || results.page === 1} icon={<ChevronLeftRegular />} label={t('permissions.pagination.previous')} onClick={() => updateParams(next => next.set('page', String(results.page - 1)))} />
        <TooltipIconButton disabled={busy || results.page === results.totalPages} icon={<ChevronRightRegular />} label={t('permissions.pagination.next')} onClick={() => updateParams(next => next.set('page', String(results.page + 1)))} />
      </div>}
    </>}
    {admin && editor.invocation && <AccessRecordDialog data={scopeData} principalData={principalData} records={data.records ?? []} initialPrincipal={editor.invocation.value.principal} initialScope={editor.invocation.value.scope} key={editor.invocation.key} onOpenChange={open => { if (!open) editor.close(); }} onSaved={refreshInBackground} open={editor.isOpen} record={editor.invocation.value.record} suggestedSortOrder={Math.max(-1, ...(data.records ?? []).map(record => record.sortOrder)) + 1} />}
  </section>;
}
