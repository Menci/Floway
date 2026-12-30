import { useEffect, useMemo } from 'react';

import { useTranslation } from '../../i18n/translation';
import {
  createPluginPanelFetch,
  ensurePluginPanelResolved,
  isPluginPanelReadyForSha256,
  pluginControlRoutesBasePath,
  usePluginPanelEntry,
  usePluginPanelPreloaded,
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
  const panelEntry = usePluginPanelEntry(pluginId);
  const preloaded = usePluginPanelPreloaded(pluginId);
  const apiBase = pluginControlRoutesBasePath(pluginId);
  const panelFetch = useMemo(() => createPluginPanelFetch(apiBase), [apiBase]);

  useEffect(() => {
    if (!isPluginPanelReadyForSha256(pluginId, pluginSha256)) {
      void ensurePluginPanelResolved(pluginId, { expectedSha256: pluginSha256 });
    }
  }, [pluginId, pluginSha256]);

  if (
    panelEntry === undefined
    || (panelEntry.status === 'ready' && panelEntry.load !== undefined && preloaded?.sha256 !== panelEntry.sha256)
  ) {
    return null;
  }

  return (
    <>
      <div className={SETTINGS_SECTION_HEADER_CLASS}>
        <SectionHeader level={4} title={panelTitle} />
      </div>

      {panelEntry.status === 'degraded' ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.detail.panelUnavailableTitle')}</MessageBarTitle>
            {t('plugins.detail.panelUnavailableDescription')}
          </MessageBarBody>
        </MessageBar>
      ) : (
        <PluginErrorBoundary
          key={`${pluginId}:${panelEntry.sha256}:${preloaded?.loadSeq ?? 0}:panel`}
          pluginId={pluginId}
          showIssues={false}
        >
          {panelEntry.load !== undefined && preloaded?.status === 'error' ? (
            <ThrowPanelLoadError error={preloaded.error} />
          ) : (
            <panelEntry.Component
              apiBase={apiBase}
              fetch={panelFetch}
              initialData={panelEntry.load !== undefined && preloaded?.status === 'loaded' ? preloaded.data : undefined}
              pluginId={pluginId}
            />
          )}
        </PluginErrorBoundary>
      )}
    </>
  );
}
