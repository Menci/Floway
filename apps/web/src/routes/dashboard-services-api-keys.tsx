import { useState } from 'react';

import type { Route } from './+types/dashboard-services-api-keys';
import { requireDashboardSession } from './guards';
import { api, callApi } from '../api/client';
import { mergeResults } from '../api/partial-results';
import type { ApiKey, UpstreamOption } from '../api/types';
import { ApiKeysList } from '../components/api-keys/list';
import { useApiKeysVariants } from '../components/api-keys/variants';
import { EmptyStateLine } from '../components/ui/empty-state';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { useOutcomeToasts } from '../components/ui/outcome-toast';
import { Panel } from '../components/ui/panel';
import { useCopyToClipboard } from '../components/ui/use-copy-to-clipboard';
import { fluentComponents } from '../fluent';
import { useTranslation } from '../i18n/translation';

const { Text } = fluentComponents;

// `null` is a fetch that failed, distinct from a deployment that genuinely holds
// no keys: an empty list invites a second copy of a key that already exists.
interface ApiKeysPageData {
  keys: ApiKey[] | null;
  upstreams: UpstreamOption[] | null;
  error: string | null;
}

const unloadedPageData: Pick<ApiKeysPageData, 'keys' | 'upstreams'> = { keys: null, upstreams: null };

export async function clientLoader(): Promise<ApiKeysPageData> {
  requireDashboardSession();
  const [keysRes, upstreamsRes] = await Promise.all([
    callApi(() => api.api.keys.$get()),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
  ]);
  const { values, error } = mergeResults(unloadedPageData, {
    keys: keysRes,
    upstreams: upstreamsRes,
  });
  return { ...values, error };
}

export default function DashboardServicesApiKeys({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const clipboard = useCopyToClipboard();
  const { headerMode } = useApiKeysVariants();
  const [syncedLoader, setSyncedLoader] = useState(loaderData);
  const [keys, setKeys] = useState<ApiKey[] | null>(loaderData.keys);
  const [pageError, setPageError] = useState<string | null>(loaderData.error);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  if (syncedLoader !== loaderData) {
    setSyncedLoader(loaderData);
    setKeys(loaderData.keys);
    setPageError(loaderData.error);
  }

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
    setKeys(current => current?.map(item => (item.id === key.id ? { ...item, enabled } : item)) ?? null);
    const result = await callApi(() => api.api.keys[':id'].$patch({
      param: { id: key.id },
      json: { enabled },
    }));
    markBusy(key.id, false);
    if (result.error) {
      setKeys(current => current?.map(item => (item.id === key.id ? { ...item, enabled: key.enabled } : item)) ?? null);
      setPageError(result.error.message);
      return;
    }
    setKeys(current => current?.map(item => (item.id === key.id ? result.data : item)) ?? null);
  };

  const deleteKey = async (key: ApiKey): Promise<string | null> => {
    markBusy(key.id, true);
    const handle = toasts.start(t('apiKeys.toast.delete.pending', { name: key.name }));
    const result = await callApi(() => api.api.keys[':id'].$delete({ param: { id: key.id } }));
    markBusy(key.id, false);
    if (result.error) {
      handle.settle();
      return result.error.message;
    }
    handle.succeed(t('apiKeys.toast.delete.success', { name: key.name }));
    setKeys(current => current?.filter(item => item.id !== key.id) ?? null);
    return null;
  };

  const upstreams = loaderData.upstreams;
  const loaded = keys !== null && upstreams !== null;

  return <section className="grid gap-3 min-w-0">
    {headerMode === 'pinned' && (
      <Text size={200} className="text-fui-fg2 max-w-[760px]">
        {t('apiKeys.description')}
      </Text>
    )}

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
