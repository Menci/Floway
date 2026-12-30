import { useContext, useState } from 'react';
import { Navigate } from 'react-router';

import { usePluginsDataStore } from '../components/plugins/data-store';
import { PluginDetailPage } from '../components/plugins/detail-page';
import { useTranslation } from '../i18n/translation';
import type { Route } from './+types/dashboard-admin-plugins-detail';
import { requireDashboardAdmin } from './guards';
import {
  EmptyStateLine,
  OutcomeMessageBar,
  PageHeader,
  PageLeavingFrameContext,
  Panel,
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
} from '@floway-dev/web-ui';

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  await requireDashboardAdmin(request);
  return null;
}

export default function DashboardAdminPluginsDetail({ params }: Route.ComponentProps) {
  const { t } = useTranslation();
  const leaving = useContext(PageLeavingFrameContext);
  const plugins = usePluginsDataStore(state => state.plugins);
  const error = usePluginsDataStore(state => state.error);

  const livePlugin = plugins?.find(item => item.id === params.pluginId) ?? null;
  // Preserve the last snapshot after uninstall so the detail route neither
  // triggers `<Navigate replace>` before `slideBackNavigation` nor blanks to
  // `null` while the leaving transition frame animates out.
  const [entry, setEntry] = useState(() => ({
    paramPluginId: params.pluginId,
    snapshot: livePlugin,
  }));
  if (!leaving && (params.pluginId !== entry.paramPluginId || (livePlugin !== null && livePlugin !== entry.snapshot))) {
    setEntry({ paramPluginId: params.pluginId, snapshot: livePlugin });
  }

  if (plugins === null) {
    return (
      <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
        <PageHeader
          breadcrumbAriaLabel={t('plugins.breadcrumbLabel')}
          className={SETTINGS_COLUMN_MAX_WIDTH_CLASS}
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

  const activePlugin = livePlugin ?? entry.snapshot;
  if (activePlugin === null) {
    return leaving ? null : <Navigate replace to="/dashboard/admin/plugins" />;
  }

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      {error && <OutcomeMessageBar>{error}</OutcomeMessageBar>}
      <PluginDetailPage
        key={activePlugin.id}
        plugin={activePlugin}
        plugins={plugins}
      />
    </section>
  );
}
