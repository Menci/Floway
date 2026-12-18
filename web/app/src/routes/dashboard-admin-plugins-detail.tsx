import { useContext, useState } from 'react';
import { Navigate } from 'react-router';

import { usePluginsDataStore } from '../components/plugins/data-store';
import { PluginDetailPage } from '../components/plugins/detail-page';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-admin-plugins-detail';
import { requireDashboardAdmin } from './guards';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import {
  EmptyStateLine,
  OutcomeMessageBar,
  PageHeader,
  PageLeavingFrameContext,
  Panel,
} from '@floway-dev/web-ui';

interface DetailEntry {
  readonly paramPluginId: string | undefined;
  readonly snapshot: PluginRuntimeReport | null;
}

const buildDetailEntry = (
  paramPluginId: string | undefined,
  plugins: readonly PluginRuntimeReport[] | null,
): DetailEntry => ({
  paramPluginId,
  snapshot: plugins?.find(item => item.id === paramPluginId) ?? null,
});

export async function clientLoader() {
  await requireDashboardAdmin();
  return null;
}

export default function DashboardAdminPluginsDetail({ params }: Route.ComponentProps) {
  const { t } = useTranslation();
  const leaving = useContext(PageLeavingFrameContext);
  const supported = usePluginsDataStore(state => state.supported);
  const plugins = usePluginsDataStore(state => state.plugins);
  const error = usePluginsDataStore(state => state.error);

  // Preserve the last snapshot while a leaving transition frame animates out
  // after uninstall so the exiting page does not redirect mid-exit.
  const [entry, setEntry] = useState<DetailEntry>(() => buildDetailEntry(params.pluginId, plugins));
  const livePlugin = plugins?.find(item => item.id === params.pluginId) ?? null;
  if (!leaving && (params.pluginId !== entry.paramPluginId || (livePlugin !== null && livePlugin !== entry.snapshot))) {
    setEntry({ paramPluginId: params.pluginId, snapshot: livePlugin });
  }

  if (plugins === null) {
    return (
      <section className="grid gap-3 min-w-0 max-w-[960px]">
        <PageHeader
          breadcrumbAriaLabel={t('plugins.breadcrumbLabel')}
          segments={[
            { label: t('plugins.title'), to: '/dashboard/admin/plugins' },
            { label: t('plugins.detail.documentTitle') },
          ]}
        />
        {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
        <Panel><EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine></Panel>
      </section>
    );
  }

  const activePlugin = livePlugin ?? (leaving ? entry.snapshot : null);
  if (activePlugin === null) {
    return leaving ? null : <Navigate replace to="/dashboard/admin/plugins" />;
  }

  return (
    <section className="grid gap-3 min-w-0 max-w-[960px]">
      {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
      <PluginDetailPage
        key={activePlugin.id}
        plugin={activePlugin}
        supported={supported === true}
      />
    </section>
  );
}
