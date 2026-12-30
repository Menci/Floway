import { useCallback, useRef, useState } from 'react';

import { changeQuota, loadQuotas, type Quota } from '../components/user-quotas/data';
import { QuotaDialog } from '../components/user-quotas/dialog';
import { quotaScope, QuotaTable } from '../components/user-quotas/table';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-admin-quotas';
import { requireDashboardSession } from './guards';
import {
  ConfirmDialog,
  EmptyStateLine,
  PageHeader,
  Panel,
  OutcomeMessageBar,
  useOutcomeToasts,
  ResourceListActions,
  useDialogInvocation,
  usePollWhileVisible,
  useRefresh,
} from '@floway-dev/web-ui';

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  requireDashboardSession();
  return await loadQuotas(request.signal);
}

export default function DashboardAdminQuotas({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [data, setData] = useState(loaderData.data);
  const [pageError, setPageError] = useState(Boolean(loaderData.error));
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState(false);
  const editor = useDialogInvocation<Quota | null>();
  const confirm = useDialogInvocation<{ action: 'delete' | 'reset'; quota: Quota }>();
  const trigger = useRef<HTMLElement | null>(null);
  const rememberTrigger = () => {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const restoreFocus = () => {
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
    trigger.current = null;
  };
  const edit = (quota: Quota | null) => {
    rememberTrigger();
    editor.open(quota);
  };
  const reload = useCallback(async (signal: AbortSignal) => {
    const result = await loadQuotas(signal);
    if (signal.aborted) return;
    if (result.data !== undefined) setData(result.data);
    setPageError(Boolean(result.error));
  }, []);
  const { poll, refresh, refreshing } = useRefresh(reload);
  usePollWhileVisible(poll);

  const mutate = async (action: 'delete' | 'reset', quota: Quota) => {
    if (saving) return;
    setSaving(true);
    setActionError(false);
    try {
      const result = await changeQuota(quota, action);
      if (result.error !== undefined) {
        setActionError(true);
        return;
      }
      confirm.close();
      toasts.succeed(t(action === 'delete' ? 'quotas.outcome.deleted' : 'quotas.outcome.reset'));
      await refresh();
    } finally {
      setSaving(false);
    }
  };

  const options = data?.options ?? null;
  const pending = confirm.invocation?.value;
  const listActions = {
    disabled: saving,
    refreshing,
    refreshLabel: t('quotas.actions.refresh'),
    onRefresh: () => void refresh(),
  };
  return <section aria-busy={refreshing || saving} className="dashboard-page">
    <PageHeader
      title={t('quotas.title')}
      actions={options === null ? <ResourceListActions {...listActions} />
        : <ResourceListActions {...listActions} createLabel={t('quotas.actions.add')} onCreate={() => edit(null)} />}
    />
    {pageError && <OutcomeMessageBar onDismiss={() => setPageError(false)}>{t('quotas.errors.load')}</OutcomeMessageBar>}
    {data === undefined ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel> : <QuotaTable
      quotas={data.quotas}
      disabled={refreshing || saving}
      {...(options === null ? {} : {
        actions: {
          edit,
          confirm: (action, quota) => { rememberTrigger(); setActionError(false); confirm.open({ action, quota }); },
        },
      })}
    />}
    {options !== null && editor.invocation && <QuotaDialog
      key={editor.invocation.key}
      quota={editor.invocation.value}
      options={options}
      open={editor.isOpen}
      onClose={editor.close}
      onExited={restoreFocus}
      onSaved={async () => { toasts.succeed(t('quotas.outcome.saved')); await refresh(); }}
    />}
    {pending && <ConfirmDialog
      key={confirm.invocation!.key}
      open={confirm.isOpen}
      onExited={restoreFocus}
      actionIntent={pending.action === 'reset' ? 'primary' : 'danger'}
      title={t(pending.action === 'delete' ? 'quotas.dialog.delete' : 'quotas.dialog.reset')}
      message={t(pending.action === 'delete' ? 'quotas.dialog.deleteMessage' : 'quotas.dialog.resetMessage', { user: pending.quota.username, scope: quotaScope(pending.quota, t) })}
      actionLabel={t(pending.action === 'delete' ? 'quotas.actions.delete' : 'quotas.actions.reset')}
      busy={saving}
      error={actionError ? t('quotas.errors.changeFailed') : null}
      onDismissError={() => setActionError(false)}
      onConfirm={() => void mutate(pending.action, pending.quota)}
      onOpenChange={open => { if (!open) confirm.close(); }}
    />}
  </section>;
}
