import { useEffect, useMemo } from 'react';

import { useTranslation } from '../../i18n/translation';
import { useWebPluginClientState } from '../../plugins/client-state';
import {
  createPluginPanelFetch,
  ensurePluginPanelResolved,
  isPluginPanelReadyForSha256,
  pluginControlRoutesBasePath,
  usePluginPanelSnapshot,
} from '../../plugins/panel-driver';
import { PluginErrorBoundary } from './error-boundary';
import {
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
} from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

function ThrowPanelLoadError({ error }: { readonly error: Error }): never {
  throw error;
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
  const hasSyncError = useWebPluginClientState().syncError !== null;
  const snapshot = usePluginPanelSnapshot(pluginId);
  const apiBase = pluginControlRoutesBasePath(pluginId);
  const panelFetch = useMemo(() => createPluginPanelFetch(apiBase), [apiBase]);

  useEffect(() => {
    if (hasSyncError || isPluginPanelReadyForSha256(pluginId, pluginSha256)) {
      return;
    }
    const controller = new AbortController();
    void ensurePluginPanelResolved(pluginId, {
      expectedSha256: pluginSha256,
      signal: controller.signal,
    });
    return () => {
      controller.abort();
    };
  }, [hasSyncError, pluginId, pluginSha256]);

  if (snapshot === undefined) {
    return null;
  }

  return (
    <>
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={panelTitle} />
      </div>

      {snapshot.status === 'degraded' ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.detail.panelUnavailableTitle')}</MessageBarTitle>
            {t('plugins.detail.panelUnavailableDescription')}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <PluginErrorBoundary
          key={`${pluginId}:${snapshot.sha256}:${snapshot.loadSeq}:panel`}
          pluginId={pluginId}
          showIssues={false}
        >
          {snapshot.status === 'load-error' ? (
            <ThrowPanelLoadError error={snapshot.error} />
          ) : (
            <snapshot.Component
              apiBase={apiBase}
              fetch={panelFetch}
              initialData={snapshot.initialData}
              pluginId={pluginId}
            />
          )}
        </PluginErrorBoundary>
      )}
    </>
  );
}
