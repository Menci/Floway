import { PuzzlePieceRegular } from '@fluentui/react-icons';

import { i18n } from '../../i18n';
import { useTranslation } from '../../i18n/translation';
import { useWebPluginClientState } from '../../plugins/client-state';
import { PluginConfigPreview } from './config-preview';
import { PluginErrorBoundary } from './error-boundary';
import { PluginIssuesExpander } from './issues-expander';
import {
  resolvePluginLocalizedText,
  type PluginDiagnosticItem,
  type PluginLocalizedText,
} from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration, UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { SETTINGS_PAGE_CLASS } from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

function DegradedConfigView({
  config,
  diagnostics,
  displayName,
  serverUnavailable,
}: {
  config: unknown;
  diagnostics: readonly PluginDiagnosticItem[];
  displayName: PluginLocalizedText;
  serverUnavailable: boolean;
}) {
  const { t, i18n: activeI18n } = useTranslation();
  const resolvedDisplayName = resolvePluginLocalizedText(displayName, activeI18n.language);

  return (
    <div className="grid gap-3">
      <MessageBar intent={serverUnavailable ? 'error' : 'warning'}>
        <MessageBarBody>
          <MessageBarTitle>
            {t(
              serverUnavailable ? 'plugins.degraded.bannerTitle' : 'plugins.degraded.uiUnavailableBannerTitle',
              { name: resolvedDisplayName },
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
  displayName: PluginLocalizedText,
  diagnostics: readonly PluginDiagnosticItem[],
): AnyUpstreamWebRegistration => {
  const ConfigSection = ({ record }: UpstreamConfigSectionProps) => (
    <DegradedConfigView
      config={record.config}
      diagnostics={diagnostics}
      displayName={displayName}
      serverUnavailable={record.pluginUnavailable === true}
    />
  );

  return {
    kind,
    catalogMode: 'remote',
    get defaultName() {
      return resolvePluginLocalizedText(displayName, i18n.language);
    },
    get displayName() {
      return resolvePluginLocalizedText(displayName, i18n.language);
    },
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
  declaredDisplayName: PluginLocalizedText,
): AnyUpstreamWebRegistration => {
  const InnerConfigSection = registration.ConfigSection;
  const WrappedConfigSection = (props: UpstreamConfigSectionProps) => {
    const clientEntry = useWebPluginClientState().plugins[pluginId];
    if (props.record.pluginUnavailable === true) {
      return (
        <DegradedConfigView
          config={props.record.config}
          diagnostics={clientEntry?.diagnostics ?? []}
          displayName={declaredDisplayName}
          serverUnavailable
        />
      );
    }
    return (
      <PluginErrorBoundary
        configPreview={props.record.config}
        key={`${pluginId}:${sha256}:${registration.kind}:${props.record.id}:config`}
        pluginId={pluginId}
      >
        <InnerConfigSection {...props} />
      </PluginErrorBoundary>
    );
  };

  const InnerApiPathsSection = registration.ApiPathsSection;
  const WrappedApiPathsSection = InnerApiPathsSection === undefined
    ? undefined
    : (props: { readonly readOnly: boolean }) => (
        <PluginErrorBoundary
          key={`${pluginId}:${sha256}:${registration.kind}:api-paths`}
          pluginId={pluginId}
        >
          <InnerApiPathsSection {...props} />
        </PluginErrorBoundary>
      );

  return {
    ...registration,
    get displayName() {
      return resolvePluginLocalizedText(declaredDisplayName, i18n.language);
    },
    ConfigSection: WrappedConfigSection,
    ...(WrappedApiPathsSection !== undefined ? { ApiPathsSection: WrappedApiPathsSection } : {}),
  };
};
