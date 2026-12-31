import { DismissRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useSearchParams, type ShouldRevalidateFunctionArgs } from 'react-router';

import { api, callApi } from '../api/client';
import type { ApiKey } from '../api/types';
import { RequestDetailPanel } from '../components/requests/detail';
import { refreshRequestKeys } from '../components/requests/key-refresh';
import { RequestListPanel } from '../components/requests/list';
import {
  EMPTY_RECORD_DETAIL,
  loadRecordDetailOffThread,
  type LoadedRecordDetail,
} from '../components/requests/record-detail-client';
import { useDumpSubscription } from '../components/requests/use-dump-subscription';
import { useTranslation } from '../i18n/translation';
import { ensureUpstreamKindsResolved } from '../upstreams';
import type { Route } from './+types/dashboard-monitor-requests';
import { dashboardWorkspaceHandle } from './dashboard-route-handle';
import { requireDashboardSession } from './guards';
import { sortApiKeysByName, type DumpMetadata } from '@floway-dev/gateway-contracts';
import { useEntryRewrite, useMediaQuery } from '@floway-dev/web-lib';
import { PageHeader, EmptyState, EmptyStateLine, PANE_GAP_CLASS, OpenLinkLabel, OutcomeMessageBar, Panel, RouteLink, usePollWhileVisible, useRefresh } from '@floway-dev/web-ui';
import { Button, DrawerBody, DrawerHeader, DrawerHeaderTitle, OverlayDrawer } from '@floway-dev/web-winui';

export const handle = dashboardWorkspaceHandle;

interface DetailState extends LoadedRecordDetail {
  recordId: string | null;
  source: LoaderData;
}

// `null` is a fetch that failed, distinct from an account that genuinely holds
// no key with dump retention: an empty list sends the operator off to create a
// key they may already have.
interface LoaderData extends LoadedRecordDetail {
  error: string | null;
  keys: ApiKey[] | null;
  loadedRecordId?: string | null;
  records: DumpMetadata[];
  recordsError: string | null;
  selectedKeyId: string | null;
}

const loadRecordDetail = async (
  keyId: string,
  recordId: string,
  signal?: AbortSignal,
): Promise<LoadedRecordDetail> => {
  const [loaded, { default: editor }] = await Promise.all([
    loadRecordDetailOffThread(keyId, recordId, signal),
    import('@floway-dev/web-ui/body-editor'),
  ]);
  if (signal?.aborted) return EMPTY_RECORD_DETAIL;
  const kind = loaded.summary?.meta.upstream?.kind;
  if (kind) {
    await ensureUpstreamKindsResolved([kind]);
    if (signal?.aborted) return EMPTY_RECORD_DETAIL;
  }
  return { ...loaded, editor };
};

// Selecting or closing a record changes only `?record=...`; skip re-running
// `clientLoader` so row clicks do not refetch `/api/keys` and the records page.
export const shouldRevalidate = ({
  currentUrl,
  defaultShouldRevalidate,
  nextUrl,
}: ShouldRevalidateFunctionArgs): boolean => {
  if (currentUrl.pathname !== nextUrl.pathname) return defaultShouldRevalidate;
  if (currentUrl.searchParams.get('key') !== nextUrl.searchParams.get('key')) return defaultShouldRevalidate;
  if ((currentUrl.searchParams.get('q') ?? '') !== (nextUrl.searchParams.get('q') ?? '')) return defaultShouldRevalidate;
  if ((currentUrl.searchParams.get('failures') === 'true') !== (nextUrl.searchParams.get('failures') === 'true')) return defaultShouldRevalidate;
  return false;
};

export async function clientLoader({ request }: Route.ClientLoaderArgs): Promise<LoaderData> {
  requireDashboardSession(request);
  const keysResult = await callApi(() => api.api.keys.$get());
  const keys = keysResult.data
    ? sortApiKeysByName(keysResult.data.filter(key => key.dump_retention_seconds !== null))
    : null;
  const url = new URL(request.url);
  const requestedKeyId = url.searchParams.get('key');
  const selectedKeyId = keys === null
    ? null
    : keys.some(key => key.id === requestedKeyId) ? requestedKeyId : keys[0]?.id ?? null;
  const recordId = url.searchParams.get('record');
  if (!selectedKeyId) {
    return { ...EMPTY_RECORD_DETAIL, error: keysResult.error?.message ?? null, keys, loadedRecordId: null, records: [], recordsError: null, selectedKeyId };
  }
  const [recordsResult, detail] = await Promise.all([
    callApi(() => api.api.dump.keys[':keyId'].records.$get({ param: { keyId: selectedKeyId }, query: { limit: '100', q: url.searchParams.get('q') ?? '', failures: url.searchParams.get('failures') === 'true' ? 'true' : 'false' } })),
    recordId
      ? loadRecordDetail(selectedKeyId, recordId, request.signal)
      : Promise.resolve(EMPTY_RECORD_DETAIL),
  ]);
  const records = recordsResult.data?.records ?? [];
  const kinds = records.flatMap(record => (record.upstream ? [record.upstream.kind] : []));
  if (detail.summary?.meta.upstream?.kind) {
    kinds.push(detail.summary.meta.upstream.kind);
  }
  await ensureUpstreamKindsResolved(kinds);
  return {
    ...detail,
    error: keysResult.error?.message ?? null,
    keys,
    loadedRecordId: recordId,
    records,
    recordsError: recordsResult.error?.message ?? null,
    selectedKeyId,
  };
}

// The page holds its selection in the URL, so the list rows read their address
// from the same builder the selection is written with.
const selectionSearch = (keyId: string, recordId?: string | null): URLSearchParams => {
  const search = new URLSearchParams();
  search.set('key', keyId);
  if (recordId) search.set('record', recordId);
  return search;
};

export default function DashboardMonitorRequests({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rewrite = useEntryRewrite();
  // Tied to the loader payload it came from: a navigation discards it rather than showing one route's keys under another's URL.
  const [replacement, setReplacement] = useState<{ source: LoaderData; keys: ApiKey[] | null; keysError: string | null; recordsError: string | null } | null>(null);
  const shown = replacement?.source === loaderData
    ? replacement
    : { source: loaderData, keys: loaderData.keys, keysError: loaderData.error, recordsError: loaderData.recordsError };
  const { keys, keysError } = shown;
  const narrow = useMediaQuery('(max-width: 1200px)');
  const [detailState, setDetailState] = useState<DetailState | null>(null);
  const selectedRecordId = searchParams.get('record');
  const selectedKeyId = loaderData.selectedKeyId;
  const q = searchParams.get('q') ?? '';
  const failures = searchParams.get('failures') === 'true';

  const hasLoaderDetail = loaderData.summary !== null || loaderData.recordError !== null;
  if (selectedRecordId === null && (detailState !== null || hasLoaderDetail) && (detailState?.source !== loaderData || detailState.recordId !== null)) {
    setDetailState({ ...EMPTY_RECORD_DETAIL, recordId: null, source: loaderData });
  }

  const loaderRecordId = loaderData.loadedRecordId ?? loaderData.summary?.meta.id ?? null;
  const matchingDetailState = detailState?.source === loaderData ? detailState : null;
  const hasLoadedSelectedRecord =
    selectedRecordId === null
    || selectedRecordId === loaderRecordId
    || matchingDetailState?.recordId === selectedRecordId;

  useEffect(() => {
    if (!selectedKeyId || !selectedRecordId || hasLoadedSelectedRecord) return;
    const controller = new AbortController();
    void loadRecordDetail(selectedKeyId, selectedRecordId, controller.signal).then(loaded => {
      if (controller.signal.aborted) return;
      setDetailState({ ...loaded, recordId: selectedRecordId, source: loaderData });
    });
    return () => controller.abort();
  }, [hasLoadedSelectedRecord, loaderData, selectedKeyId, selectedRecordId]);

  const activeDetail: LoadedRecordDetail =
    selectedRecordId === null
      ? EMPTY_RECORD_DETAIL
      : matchingDetailState?.recordId === selectedRecordId
        ? matchingDetailState
        : selectedRecordId === loaderRecordId
          ? loaderData
          : matchingDetailState ?? loaderData;

  const subscription = useDumpSubscription(selectedKeyId, loaderData.records, q, failures);
  const { loadOlder } = subscription;
  const changeFilter = useCallback((query: string, onlyFailures: boolean) => {
    if (!selectedKeyId) return;
    const next = selectionSearch(selectedKeyId);
    if (query) next.set('q', query);
    if (onlyFailures) next.set('failures', 'true');
    setSearchParams(next, rewrite);
  }, [rewrite, selectedKeyId, setSearchParams]);

  const addressOfRecord = useCallback((recordId: string) => {
    const next = selectionSearch(selectedKeyId!, recordId);
    if (q) next.set('q', q);
    if (failures) next.set('failures', 'true');
    return `?${next}`;
  }, [failures, q, selectedKeyId]);

  const updateSelection = useCallback((keyId: string, recordId?: string | null) => {
    const next = selectionSearch(keyId, recordId);
    if (keyId === selectedKeyId) {
      if (q) next.set('q', q);
      if (failures) next.set('failures', 'true');
    }
    setSearchParams(next, rewrite);
  }, [failures, q, rewrite, selectedKeyId, setSearchParams]);

  const onKeyChange = useCallback((keyId: string) => updateSelection(keyId), [updateSelection]);
  const onRecordChange = useCallback((recordId: string) => {
    if (selectedKeyId) updateSelection(selectedKeyId, recordId);
  }, [selectedKeyId, updateSelection]);
  const onLoadOlder = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);

  const reloadKeys = useCallback((signal: AbortSignal) => refreshRequestKeys({
    currentKeys: keys,
    load: keySignal => callApi(() => api.api.keys.$get(undefined, { init: { signal: keySignal } })),
    onNavigate: nextSelectedKeyId => {
      const next = nextSelectedKeyId === null ? new URLSearchParams() : selectionSearch(nextSelectedKeyId);
      void navigate(`/dashboard/monitor/requests${next.size ? `?${next}` : ''}`, rewrite);
    },
    onUpdate: (nextKeys, error) => setReplacement(current => ({
      source: loaderData,
      keys: nextKeys,
      keysError: error,
      recordsError: current?.source === loaderData ? current.recordsError : loaderData.recordsError,
    })),
    selectedKeyId: loaderData.selectedKeyId,
    signal,
  }), [keys, loaderData, navigate, rewrite]);

  const { poll } = useRefresh(reloadKeys);
  usePollWhileVisible(poll);

  // One bar reports whichever of the three sources failed, so a dismissal clears all three.
  const dismissListError = () => {
    subscription.dismissError();
    setReplacement({ ...shown, keysError: null, recordsError: null });
  };

  return (
    <section className="flex flex-col h-full min-h-0 gap-4 min-w-0">
      <PageHeader title={t('requests.title')} />
      {keysError && (keys === null || keys.length === 0) ? (
        <OutcomeMessageBar onDismiss={() => setReplacement({ ...shown, keysError: null })}>{keysError}</OutcomeMessageBar>
      ) : keys === null ? (
        <Panel className="!grid"><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
      ) : keys.length === 0 ? (
        <Panel className="!grid">
          <EmptyState
            action={<RouteLink to="/dashboard/services/api-keys">
              <OpenLinkLabel>{t('requests.apiKeysLink')}</OpenLinkLabel>
            </RouteLink>}
            align="start"
            description={t('requests.noKeysDescription')}
            title={t('requests.noKeys')}
          />
        </Panel>
      ) : selectedKeyId ? narrow ? <>
        <Panel className="!block flex-1 overflow-hidden min-w-0" padding="flush">
          <RequestListPanel
            key={selectedKeyId}
            q={q} failures={failures} onFilterChange={changeFilter}
            addressOfRecord={addressOfRecord}
            apiKeys={keys}
            error={subscription.error ?? shown.recordsError ?? keysError}
            hasOlder={subscription.hasOlder}
            onDismissError={dismissListError}
            onKeyChange={onKeyChange}
            onLoadOlder={onLoadOlder}
            onRecordChange={onRecordChange}
            records={subscription.records}
            selectedKeyId={selectedKeyId}
            selectedRecordId={selectedRecordId}
          />
        </Panel>
        {/* Closing drops `record` from the URL at once, while Fluent slides the
            surface out, so the panel retains the record it was drawing until
            `unmountOnClose` fires. The retained record is no longer actionable,
            so it leaves `inert`; that attribute sits on an element of ours
            because Fluent forwards only its own allowlisted native props to a
            slot's DOM node. */}
        <OverlayDrawer onOpenChange={(_, data) => { if (!data.open) updateSelection(selectedKeyId); }} open={selectedRecordId !== null} position="end" size="full">
          <DrawerHeader>
            <DrawerHeaderTitle action={<Button appearance="subtle" aria-label={t('requests.closeDetails')} icon={<DismissRegular />} onClick={() => updateSelection(selectedKeyId)} />}>
              {t('requests.detailTitle')}
            </DrawerHeaderTitle>
          </DrawerHeader>
          <DrawerBody className="!p-0 min-h-0">
            <div className="h-full min-h-0" inert={selectedRecordId === null}>
              <RequestDetailPanel detail={activeDetail} recordId={selectedRecordId} retainLastRecord />
            </div>
          </DrawerBody>
        </OverlayDrawer>
      </> : (
        <div className={`flex-1 min-h-0 min-w-0 grid grid-cols-[minmax(0,1fr)_420px] ${PANE_GAP_CLASS}`}>
          <Panel className="!block overflow-hidden min-w-0 h-full" padding="flush">
            <RequestDetailPanel detail={activeDetail} recordId={selectedRecordId} retainLastRecord={false} />
          </Panel>
          <Panel className="!block overflow-hidden min-w-0 h-full" padding="flush">
            <RequestListPanel
              key={selectedKeyId}
              q={q} failures={failures} onFilterChange={changeFilter}
              addressOfRecord={addressOfRecord}
              apiKeys={keys}
              error={subscription.error ?? shown.recordsError ?? keysError}
              hasOlder={subscription.hasOlder}
              onDismissError={dismissListError}
              onKeyChange={onKeyChange}
              onLoadOlder={onLoadOlder}
              onRecordChange={onRecordChange}
              records={subscription.records}
              selectedKeyId={selectedKeyId}
              selectedRecordId={selectedRecordId}
            />
          </Panel>
        </div>
      ) : null}
    </section>
  );
}
