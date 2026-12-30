import { Suspense, useEffect, useMemo } from 'react';

import { flowaySessionHeader, getSessionToken } from '../../auth/session';
import { useTranslation } from '../../i18n/translation';
import { ensurePluginPanelResolved } from '../../plugins/loader';
import {
  usePluginPanelEntry,
  type PluginPanelComponent,
} from '../../plugins/panel-driver';
import { PluginErrorBoundary } from './error-boundary';
import type { PluginPanelFetch } from '@floway-dev/gateway-plugins-shared';
import { pluginLocaleNamespace, useNamespaceTranslation } from '@floway-dev/web-i18n';
import {
  ContentLoadingScreen,
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
} from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

const pluginControlRoutesBasePath = (pluginId: string): string =>
  `/api/plugins/${encodeURIComponent(pluginId)}/ext`;

const createPluginPanelFetch = (apiBase: string): PluginPanelFetch =>
  async (input, init) => {
    const rawUrl = input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.href
        : input;
    const resolved = new URL(rawUrl, window.location.href);
    if (
      resolved.origin !== window.location.origin
      || (resolved.pathname !== apiBase && !resolved.pathname.startsWith(`${apiBase}/`))
    ) {
      throw new Error(
        `Plugin panel fetch is restricted to same-origin requests under "${apiBase}" (got "${resolved.href}").`,
      );
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const token = getSessionToken();
    if (token) {
      headers.set(flowaySessionHeader, token);
    }

    return await fetch(input, { ...init, headers });
  };

export { createPluginPanelFetch as createPluginPanelFetchForTesting };

function PluginPanelHost({
  Component,
  pluginId,
}: {
  readonly Component: PluginPanelComponent;
  readonly pluginId: string;
}) {
  const { t } = useNamespaceTranslation(pluginLocaleNamespace(pluginId));
  const apiBase = pluginControlRoutesBasePath(pluginId);
  const panelFetch = useMemo(() => createPluginPanelFetch(apiBase), [apiBase]);

  return (
    <Component
      apiBase={apiBase}
      fetch={panelFetch}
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
    void ensurePluginPanelResolved(pluginId, { expectedSha256: pluginSha256 });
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
