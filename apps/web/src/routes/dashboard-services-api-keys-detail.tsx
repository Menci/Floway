import { redirect, type ShouldRevalidateFunctionArgs } from 'react-router';

import type { Route } from './+types/dashboard-services-api-keys-detail';
import { requireDashboardSession } from './guards';
import { api, callApi } from '../api/client';
import { mapResult, mergeResults } from '../api/partial-results';
import type { ApiKey, ControlPlaneModel, UpstreamOption } from '../api/types';
import type { AgentSetupLease } from '../components/api-keys/agent-setup';
import { ApiKeyDetailPage } from '../components/api-keys/detail-page';
import { DashboardPageHeader } from '../components/ui/dashboard-page-header';
import { EmptyStateLine } from '../components/ui/empty-state';
import { OutcomeMessageBar } from '../components/ui/outcome-message-bar';
import { Panel } from '../components/ui/panel';
import { useTranslation } from '../i18n/translation';
import { dashboardSubpageHandle } from '../lib/dashboard-route-handle';

export const handle = dashboardSubpageHandle('/dashboard/services/api-keys');

interface DetailLoaderData {
  mode: 'create' | 'edit';
  apiKey: ApiKey | null;
  upstreams: UpstreamOption[] | null;
  models: ControlPlaneModel[] | null;
  setupLease: AgentSetupLease | null;
  setupError: string | null;
  error: string | null;
}

// Tracks the exact key ID created on `/new` right before replacing the URL in
// place so `shouldRevalidate` skips only that handoff and still reloads on any
// direct navigation from `/new` to an unrelated existing key.
let pendingInPlaceCreatedId: string | null = null;

export const markCreatedKeyInPlace = (id: string) => {
  pendingInPlaceCreatedId = id;
};

export async function clientLoader({ params }: Route.ClientLoaderArgs): Promise<DetailLoaderData> {
  requireDashboardSession();
  const keyId = params.keyId;
  const isCreate = keyId === 'new';

  if (isCreate) {
    const [upstreamsRes, modelsRes] = await Promise.all([
      callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
      callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
    ]);
    const { values, error } = mergeResults(
      { upstreams: null as UpstreamOption[] | null, models: null as ControlPlaneModel[] | null },
      {
        upstreams: upstreamsRes,
        models: mapResult(modelsRes, body => body.data),
      },
    );
    return {
      mode: 'create',
      apiKey: null,
      upstreams: values.upstreams,
      models: values.models,
      setupLease: null,
      setupError: null,
      error,
    };
  }

  const [keyRes, upstreamsRes, modelsRes, setupRes] = await Promise.all([
    callApi(() => api.api.keys[':id'].$get({ param: { id: keyId } })),
    callApi(() => api.api['upstream-options'].$get({ query: { view: 'key' } })),
    callApi(() => api.api.models.$get({ query: { include_unlisted: 'true' } })),
    callApi(() => api.api.setup.$post({ json: { apiKeyId: keyId } })),
  ]);

  if (keyRes.error?.status === 404) {
    throw redirect('/dashboard/services/api-keys');
  }

  const { values, error } = mergeResults(
    {
      apiKey: null as ApiKey | null,
      upstreams: null as UpstreamOption[] | null,
      models: null as ControlPlaneModel[] | null,
    },
    {
      apiKey: keyRes,
      upstreams: upstreamsRes,
      models: mapResult(modelsRes, body => body.data),
    },
  );

  return {
    mode: 'edit',
    apiKey: values.apiKey,
    upstreams: values.upstreams,
    models: values.models,
    setupLease: setupRes.data ?? null,
    setupError: setupRes.error?.message ?? null,
    error,
  };
}

// Saving a newly created key without returning replaces `/new` with `/:id` in
// place; the mounted editor already holds the saved record, upstreams, and
// models, so skipping revalidation avoids an unmount flicker or redundant fetch.
export const shouldRevalidate = ({
  currentParams,
  defaultShouldRevalidate,
  nextParams,
}: ShouldRevalidateFunctionArgs): boolean => {
  if (
    pendingInPlaceCreatedId !== null
    && currentParams.keyId === 'new'
    && nextParams.keyId === pendingInPlaceCreatedId
  ) {
    pendingInPlaceCreatedId = null;
    return false;
  }
  return defaultShouldRevalidate;
};

export default function DashboardServicesApiKeysDetail({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const { apiKey, mode, models, upstreams } = loaderData;
  if (upstreams === null || models === null || (mode === 'edit' && apiKey === null)) {
    return <section className="grid gap-3 min-w-0 max-w-[960px]">
      <DashboardPageHeader
        breadcrumbAriaLabel={t('apiKeys.breadcrumbLabel')}
        segments={[
          { label: t('apiKeys.title'), to: '/dashboard/services/api-keys' },
          { label: t(mode === 'create' ? 'apiKeys.detail.documentTitleNew' : 'apiKeys.detail.documentTitleEdit') },
        ]}
      />
      {loaderData.error && <OutcomeMessageBar>{loaderData.error}</OutcomeMessageBar>}
      <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
    </section>;
  }

  return <section className="grid gap-3 min-w-0 max-w-[960px]">
    {loaderData.error && <OutcomeMessageBar>{loaderData.error}</OutcomeMessageBar>}
    <ApiKeyDetailPage
      initialKey={apiKey}
      initialSetupError={loaderData.setupError}
      initialSetupLease={loaderData.setupLease}
      key={mode === 'create' ? 'create' : apiKey!.id}
      models={models}
      onCreatedInPlace={markCreatedKeyInPlace}
      upstreams={upstreams}
    />
  </section>;
}
