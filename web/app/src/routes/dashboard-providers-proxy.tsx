import { useState } from 'react';

import { abortOptions, api, callApi, callApiNoContent } from '../api/client';
import { mergeResults } from '../api/partial-results';
import type { ProxyRecord, BackoffRow } from '../api/types';
import { useConfirmedAction } from '../components/confirmed-action';
import { ProxyDialog } from '../components/proxy/dialog';
import { ProxyList } from '../components/proxy/list';
import { useTranslation } from '../i18n/translation';
import { ensureUpstreamKindsResolved } from '../upstreams';
import type { Route } from './+types/dashboard-providers-proxy';
import { requireDashboardAdmin } from './guards';
import { PageHeader, EmptyStateLine, OutcomeMessageBar, Panel, ResourceListActions, ResourceListPanel, useDialogInvocation, useRefresh } from '@floway-dev/web-ui';

// `null` is a fetch that failed, distinct from a deployment that genuinely has
// no proxy: an empty list invites a second copy of a proxy that already exists.
interface LoaderData {
  proxies: ProxyRecord[] | null;
  backoffs: BackoffRow[] | null;
  error: string | null;
}

const loadPageData = async (
  current: Pick<LoaderData, 'proxies' | 'backoffs'>,
  signal?: AbortSignal,
): Promise<LoaderData> => {
  const [proxies, backoffs] = await Promise.all([
    callApi(() => api.api.proxies.$get(undefined, abortOptions(signal))),
    callApi(() => api.api.proxies.backoffs.$get(undefined, abortOptions(signal))),
  ]);
  if (backoffs.data && !signal?.aborted) {
    await ensureUpstreamKindsResolved(backoffs.data.map(row => row.upstream.kind));
  }
  const { values, error } = mergeResults(current, { proxies, backoffs });
  return { ...values, error };
};

export async function clientLoader({ request }: Route.ClientLoaderArgs): Promise<LoaderData> {
  await requireDashboardAdmin(request);
  return await loadPageData({ proxies: null, backoffs: null }, request.signal);
}

export default function DashboardProvidersProxy({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const [data, setData] = useState(loaderData);
  const { proxies, backoffs, error } = data;
  const loaded = proxies !== null && backoffs !== null;
  const editorDialog = useDialogInvocation<ProxyRecord | null>();
  const clearError = () => setData(current => ({ ...current, error: null }));
  const { refresh, refreshing } = useRefresh(async signal => {
    clearError();
    const next = await loadPageData(data, signal);
    if (!signal.aborted) setData(next);
  });
  const { busy: mutating, confirm, dialog } = useConfirmedAction(refresh);
  const openDeleteDialog = ({ id, name }: ProxyRecord) => confirm({
    actionLabel: t('proxies.actions.delete'),
    message: t('proxies.delete.message', { name }),
    title: t('proxies.delete.title'),
    pendingToast: t('proxies.toast.delete.pending', { name }),
    successToast: t('proxies.toast.delete.success', { name }),
    execute: async () => {
      const result = await callApiNoContent(() => api.api.proxies[':id'].$delete({ param: { id } }));
      const raw = result.error?.raw;
      if (result.error && raw && 'referencing_upstream_ids' in raw && raw.referencing_upstream_ids.length) {
        const message = t('proxies.delete.conflictWithIds', { ids: raw.referencing_upstream_ids.join(', ') });
        return { error: { ...result.error, message } };
      }
      return result;
    },
  });

  return (
    <section className="dashboard-page">
      <PageHeader
        actions={<ResourceListActions
          createDisabled={!loaded}
          createLabel={t('proxies.actions.create')}
          disabled={mutating}
          onCreate={() => editorDialog.open(null)}
          onRefresh={() => void refresh()}
          refreshLabel={t('proxies.actions.refresh')}
          refreshing={refreshing}
        />}
        title={t('proxies.title')}
      />

      {error && (
        <OutcomeMessageBar onDismiss={clearError}>{error}</OutcomeMessageBar>
      )}

      {!loaded ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel> : <>
        <ResourceListPanel>
          <ProxyList disabled={refreshing || mutating} proxies={proxies} onDelete={openDeleteDialog} onEdit={editorDialog.open} />
        </ResourceListPanel>

        {editorDialog.invocation && <ProxyDialog
          open={editorDialog.isOpen}
          backoffs={backoffs}
          key={editorDialog.invocation.key}
          onOpenChange={open => { if (!open) editorDialog.close(); }}
          onSaved={refresh}
          record={editorDialog.invocation.value}
        />}

        {dialog}
      </>}
    </section>
  );
}
