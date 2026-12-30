import { Suspense, useEffect } from 'react';

import { authFetch } from '../../api/auth-fetch';
import { useTranslation } from '../../i18n/translation';
import { ensurePluginPanelResolved } from '../../plugins/loader';
import {
  usePluginPanelEntry,
  type PluginPanelComponent,
} from '../../plugins/panel-driver';
import { PluginErrorBoundary } from './error-boundary';
import {
  pluginControlRoutesBasePath,
  pluginLocaleNamespace,
} from '@floway-dev/gateway-plugins-shared';
import { useNamespaceTranslation } from '@floway-dev/web-i18n';
import {
  ContentLoadingScreen,
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
} from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

function PluginPanelHost({
  Component,
  pluginId,
}: {
  readonly Component: PluginPanelComponent;
  readonly pluginId: string;
}) {
  const { t } = useNamespaceTranslation(pluginLocaleNamespace(pluginId));
  const apiBase = pluginControlRoutesBasePath(pluginId);

  return (
    <Component
      apiBase={apiBase}
      fetch={authFetch}
      pluginId={pluginId}
      t={t}
    />
  );
}

export function PluginPanelSection({
  panelTitle,
  pluginId,
  pluginSha256,
}: {
  readonly panelTitle: string;
  readonly pluginId: string;
  readonly pluginSha256: string;
}) {
  const { t } = useTranslation();
  const panelEntry = usePluginPanelEntry(pluginId);

  useEffect(() => {
    void ensurePluginPanelResolved(pluginId);
  }, [pluginId, pluginSha256]);

  return (
    <>
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={panelTitle} />
      </div>

      {panelEntry === undefined ? (
        <ContentLoadingScreen label={t('common.loading')} />
      ) : panelEntry.status === 'degraded' ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.detail.panelUnavailableTitle')}</MessageBarTitle>
            {t('plugins.detail.panelUnavailableDescription')}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <PluginErrorBoundary
          key={`${pluginId}:${panelEntry.sha256}:panel`}
          pluginId={pluginId}
          showIssues={false}
        >
          <Suspense fallback={<ContentLoadingScreen label={t('common.loading')} />}>
            <PluginPanelHost
              Component={panelEntry.Component}
              pluginId={pluginId}
            />
          </Suspense>
        </PluginErrorBoundary>
      )}
    </>
  );
}
