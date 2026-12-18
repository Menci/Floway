import { DismissCircle24Regular, ErrorCircle24Regular, PuzzlePieceRegular } from '@fluentui/react-icons';

import { useTranslation } from '../i18n/translation';
import { PluginConfigPreview } from './config-preview';
import { formatDiagnosticsSummary, PluginDiagnosticsList } from './diagnostics-list';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration, UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { SETTINGS_PAGE_CLASS, SettingsExpander } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle } = fluentComponents;

function DegradedConfigView({
  diagnostics,
  displayName,
  config,
}: {
  diagnostics: readonly PluginDiagnosticItem[];
  displayName: string;
  config: unknown;
}) {
  const { t } = useTranslation();
  const hasErrors = diagnostics.some(item => item.severity === 'error');

  return (
    <div className="grid gap-3">
      <MessageBar intent={hasErrors ? 'error' : 'warning'}>
        <MessageBarBody>
          <MessageBarTitle>{t('plugins.degraded.bannerTitle', { name: displayName })}</MessageBarTitle>
          {t('plugins.degraded.bannerDescription')}
        </MessageBarBody>
      </MessageBar>
      <div className={SETTINGS_PAGE_CLASS}>
        {diagnostics.length > 0 && (
          <SettingsExpander
            contentFlush
            defaultOpen
            description={formatDiagnosticsSummary(diagnostics, t)}
            header={t('plugins.detail.issues')}
            icon={hasErrors ? <DismissCircle24Regular /> : <ErrorCircle24Regular />}
          >
            <PluginDiagnosticsList diagnostics={diagnostics} />
          </SettingsExpander>
        )}
        <PluginConfigPreview label={t('plugins.degraded.configPreview')} value={config} />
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
    formatPlanLabel: () => displayName,
    cloneForCopy: (source, base) => ({
      ...base,
      kind: source.kind,
      config: structuredClone(source.config),
      state: structuredClone(source.state),
    }),
    prepareFormConfig: record => structuredClone(record.config),
    ConfigSection,
  };
};
