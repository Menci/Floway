import { useState } from 'react';

import { api, callApi } from '../api/client';
import type { ApiKey } from '../api/types';
import { reloadApiKeys, useApiKeysDataStore } from '../components/api-keys/data-store';
import { ApiKeysList } from '../components/api-keys/list';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-services-api-keys';
import { requireDashboardSession } from './guards';
import {
  EmptyStateLine,
  OutcomeMessageBar,
  PageHeader,
  Panel,
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
  useCopyToClipboard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  requireDashboardSession(request);
  return null;
}

export default function DashboardServicesApiKeys() {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const keys = useApiKeysDataStore(state => state.keys);
  const upstreams = useApiKeysDataStore(state => state.upstreams);
  const pageError = useApiKeysDataStore(state => state.error);
  const setPageError = useApiKeysDataStore(state => state.setError);
  const patchKeyLocal = useApiKeysDataStore(state => state.patchKeyLocal);
  const upsertKeyLocal = useApiKeysDataStore(state => state.upsertKeyLocal);
  const removeKeyLocal = useApiKeysDataStore(state => state.removeKeyLocal);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const markBusy = (id: string, busy: boolean) => {
    setBusyIds(current => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const toggleEnabled = async (key: ApiKey, enabled: boolean) => {
    if (busyIds.has(key.id)) return;
    markBusy(key.id, true);
    setPageError(null);
    patchKeyLocal(key.id, { enabled });
    const result = await callApi(() => api.api.keys[':id'].$patch({
      param: { id: key.id },
      json: { enabled },
    }));
    if (result.error) {
      markBusy(key.id, false);
      patchKeyLocal(key.id, { enabled: key.enabled });
      setPageError(result.error.message);
      return;
    }
    const refreshed = await reloadApiKeys();
    markBusy(key.id, false);
    if (refreshed.error !== null) {
      upsertKeyLocal(result.data);
      setPageError(refreshed.error);
    }
  };

  const deleteKey = async (key: ApiKey): Promise<string | null> => {
    markBusy(key.id, true);
    const handle = toasts.start(t('apiKeys.toast.delete.pending', { name: key.name }));
    const result = await callApi(() => api.api.keys[':id'].$delete({ param: { id: key.id } }));
    if (result.error) {
      markBusy(key.id, false);
      handle.settle();
      return result.error.message;
    }
    const refreshed = await reloadApiKeys();
    markBusy(key.id, false);
    if (refreshed.error !== null) {
      removeKeyLocal(key.id);
      setPageError(refreshed.error);
    }
    handle.succeed(t('apiKeys.toast.delete.success', { name: key.name }));
    return null;
  };

  const loaded = keys !== null && upstreams !== null;

  return <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
    <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('apiKeys.title')} />

    {pageError && (
      <OutcomeMessageBar onDismiss={() => setPageError(null)}>{pageError}</OutcomeMessageBar>
    )}

    {!loaded
      ? <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
      : <ApiKeysList
          busyIds={busyIds}
          clipboard={clipboard}
          keys={keys}
          onDelete={deleteKey}
          onToggleEnabled={toggleEnabled}
          upstreams={upstreams}
        />}
  </section>;
}
