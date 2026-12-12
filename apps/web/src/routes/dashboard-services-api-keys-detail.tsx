import { useContext, useState } from 'react';
import { Navigate } from 'react-router';

import type { Route } from './+types/dashboard-services-api-keys-detail';
import { requireDashboardSession } from './guards';
import type { ApiKey } from '../api/types';
import { useApiKeysDataStore } from '../components/api-keys/data-store';
import { ApiKeyDetailPage } from '../components/api-keys/detail-page';
import { DashboardLeavingFrameContext, DashboardPageHeader } from '../components/ui/dashboard-page-header';
import { EmptyStateLine } from '../components/ui/empty-state';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { Panel } from '../components/ui/panel';
import { useTranslation } from '../i18n/translation';
import { resolveClientSettings } from '@floway-dev/protocols/browser';

interface DetailEntry {
  instanceKey: string;
  paramKeyId: string | undefined;
  adoptedKeyId: string | null;
  mode: 'create' | 'edit';
  initialKey: ApiKey | null;
}

const buildDetailEntry = (paramKeyId: string | undefined, keys: ApiKey[] | null): DetailEntry => {
  if (paramKeyId === 'new') {
    return {
      instanceKey: 'new',
      paramKeyId,
      adoptedKeyId: null,
      mode: 'create',
      initialKey: null,
    };
  }
  return {
    instanceKey: paramKeyId ?? '',
    paramKeyId,
    adoptedKeyId: null,
    mode: 'edit',
    initialKey: keys?.find(item => item.id === paramKeyId) ?? null,
  };
};

export async function clientLoader() {
  requireDashboardSession();
  return null;
}

export default function DashboardServicesApiKeysDetail({ params }: Route.ComponentProps) {
  const { t } = useTranslation();
  const leaving = useContext(DashboardLeavingFrameContext);
  const keys = useApiKeysDataStore(state => state.keys);
  const upstreams = useApiKeysDataStore(state => state.upstreams);
  const models = useApiKeysDataStore(state => state.models);
  const clientSettings = useApiKeysDataStore(state => state.clientSettings);
  const codexPreview = useApiKeysDataStore(state => state.codexPreview);
  const error = useApiKeysDataStore(state => state.error);

  // Capture the entry snapshot per target key so an in-place `/new` -> `/:id`
  // replacement stays mounted without flicker and a leaving detail frame never
  // redirects mid-exit after deleting its key, while switching to another key
  // without an outer frame remount still loads the newly targeted key.
  const [entry, setEntry] = useState<DetailEntry>(() => buildDetailEntry(params.keyId, keys));
  if (!leaving && params.keyId !== entry.paramKeyId && params.keyId !== entry.adoptedKeyId) {
    setEntry(buildDetailEntry(params.keyId, keys));
  }

  if (upstreams === null || models === null || keys === null || clientSettings === null) {
    return <section className="grid gap-3 min-w-0 max-w-[960px]">
      <DashboardPageHeader
        breadcrumbAriaLabel={t('apiKeys.breadcrumbLabel')}
        segments={[
          { label: t('apiKeys.title'), to: '/dashboard/services/api-keys' },
          { label: t(entry.mode === 'create' ? 'apiKeys.detail.documentTitleNew' : 'apiKeys.detail.documentTitleEdit') },
        ]}
      />
      {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
      <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
    </section>;
  }

  if (entry.mode === 'edit' && entry.initialKey === null) {
    return leaving ? null : <Navigate replace to="/dashboard/services/api-keys" />;
  }

  const parentClientSettings = resolveClientSettings({
    global: clientSettings.global,
    user: clientSettings.user,
  });

  return <section className="grid gap-3 min-w-0 max-w-[960px]">
    {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
    <ApiKeyDetailPage
      codexPreview={codexPreview}
      initialKey={entry.initialKey}
      key={entry.instanceKey}
      models={models}
      onCreatedKey={id => setEntry(current => ({ ...current, adoptedKeyId: id }))}
      parentClientSettings={parentClientSettings}
      upstreams={upstreams}
    />
  </section>;
}
