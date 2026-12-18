import { PuzzlePieceRegular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { useWebPluginClientState } from '../../plugins/client-state';
import { PluginConfigPreview } from './config-preview';
import { PluginErrorBoundary } from './error-boundary';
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

export const wrapPluginUpstreamRegistration = (
  pluginId: string,
  sha256: string,
  registration: AnyUpstreamWebRegistration,
): AnyUpstreamWebRegistration => {
  const InnerConfigSection = registration.ConfigSection;
  const WrappedConfigSection = (props: UpstreamConfigSectionProps) => {
    const clientEntry = useWebPluginClientState().plugins[pluginId];
    if ((props.record as { pluginUnavailable?: boolean }).pluginUnavailable === true) {
      return (
        <DegradedConfigView
          config={props.record.config}
          diagnostics={clientEntry?.diagnostics ?? []}
          displayName={registration.displayName}
          serverUnavailable
        />
      );
    }
    const activeSha = clientEntry?.sha256 ?? sha256;
    return (
      <PluginErrorBoundary
        configPreview={props.record.config}
        key={`${pluginId}:${activeSha}:${registration.kind}:${props.record.id}:config`}
        pluginId={pluginId}
      >
        <InnerConfigSection {...props} />
      </PluginErrorBoundary>
    );
  };

  const InnerApiPathsSection = registration.ApiPathsSection;
  const WrappedApiPathsSection = InnerApiPathsSection === undefined
    ? undefined
    : (props: { readonly readOnly: boolean }) => {
        const clientEntry = useWebPluginClientState().plugins[pluginId];
        const activeSha = clientEntry?.sha256 ?? sha256;
        return (
          <PluginErrorBoundary
            key={`${pluginId}:${activeSha}:${registration.kind}:api-paths`}
            pluginId={pluginId}
          >
            <InnerApiPathsSection {...props} />
          </PluginErrorBoundary>
        );
      };

  return {
    ...registration,
    ConfigSection: WrappedConfigSection,
    ...(WrappedApiPathsSection !== undefined ? { ApiPathsSection: WrappedApiPathsSection } : {}),
  };
};
