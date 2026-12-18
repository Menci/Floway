import { PuzzlePieceRegular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { PluginConfigPreview } from './config-preview';
import { PluginIssuesExpander } from './issues-expander';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration, UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { SETTINGS_PAGE_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle } = fluentComponents;

export function DegradedConfigView({
  config,
  diagnostics,
  displayName,
  serverUnavailable,
}: {
  config: unknown;
  diagnostics: readonly PluginDiagnosticItem[];
  displayName: string;
  serverUnavailable: boolean;
}) {
  const { t } = useTranslation();

  return (
    <div className="grid gap-3">
      <MessageBar intent={serverUnavailable ? 'error' : 'warning'}>
        <MessageBarBody>
          <MessageBarTitle>
            {t(
              serverUnavailable ? 'plugins.degraded.bannerTitle' : 'plugins.degraded.uiUnavailableBannerTitle',
              { name: displayName },
            )}
          </MessageBarTitle>
          {t(
            serverUnavailable
              ? 'plugins.degraded.bannerDescription'
              : 'plugins.degraded.uiUnavailableBannerDescription',
          )}
        </MessageBarBody>
      </MessageBar>
      <div className={SETTINGS_PAGE_CLASS}>
        <PluginIssuesExpander diagnostics={diagnostics} />
        <PluginConfigPreview value={config} />
      </div>
    </div>
  );
}

export const createDegradedUpstreamWebRegistration = (
  kind: UpstreamKind,
  displayName: string,
  diagnostics: readonly PluginDiagnosticItem[],
): AnyUpstreamWebRegistration => {
  const ConfigSection = ({ record }: UpstreamConfigSectionProps) => (
    <DegradedConfigView
      config={record.config}
      diagnostics={diagnostics}
      displayName={displayName}
      serverUnavailable={(record as { pluginUnavailable?: boolean }).pluginUnavailable === true}
    />
  );

  return {
    kind,
    catalogMode: 'remote',
    defaultName: displayName,
    displayName,
    icon: { kind: 'component', Component: PuzzlePieceRegular },
    canFetchModelCatalog: () => false,
    formatSummary: (_record, t) => t('plugins.degraded.uiUnavailableSummary'),
    cloneForCopy: () => {
      throw new Error(`Cannot copy upstream of kind "${kind}" while its plugin UI is unavailable.`);
    },
    prepareFormConfig: record => structuredClone(record.config),
    ConfigSection,
  };
};
