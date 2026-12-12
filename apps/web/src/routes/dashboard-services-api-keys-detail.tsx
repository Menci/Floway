import { useContext, useState } from 'react';
import { Navigate } from 'react-router';

import type { Route } from './+types/dashboard-services-api-keys-detail';
import type { ApiKey } from '../api/types';
import { useApiKeysDataStore } from '../components/api-keys/data-store';
import { ApiKeyDetailPage } from '../components/api-keys/detail-page';
import { DashboardLeavingFrameContext, DashboardPageHeader } from '../components/ui/dashboard-page-header';
import { EmptyStateLine } from '../components/ui/empty-state';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { Panel } from '../components/ui/panel';
import { useTranslation } from '../i18n/translation';

export default function DashboardServicesApiKeysDetail({ params }: Route.ComponentProps) {
  const { t } = useTranslation();
  const leaving = useContext(DashboardLeavingFrameContext);
  const keys = useApiKeysDataStore(state => state.keys);
  const upstreams = useApiKeysDataStore(state => state.upstreams);
  const models = useApiKeysDataStore(state => state.models);
  const error = useApiKeysDataStore(state => state.error);

  // Capture the entry mode and key snapshot once on mount so an in-place
  // `/new` -> `/:id` replacement stays mounted without flicker and a leaving
  // detail frame never redirects mid-exit after deleting its key from the store.
  const [entry] = useState<{ mode: 'create' | 'edit'; initialKey: ApiKey | null }>(() => {
    if (params.keyId === 'new') return { mode: 'create', initialKey: null };
    return {
      mode: 'edit',
      initialKey: keys?.find(item => item.id === params.keyId) ?? null,
    };
  });

  if (upstreams === null || models === null || keys === null) {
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

  return <section className="grid gap-3 min-w-0 max-w-[960px]">
    {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
    <ApiKeyDetailPage
      initialKey={entry.initialKey}
      models={models}
      upstreams={upstreams}
    />
  </section>;
}
