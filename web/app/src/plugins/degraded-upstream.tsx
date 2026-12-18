import { PuzzlePieceRegular } from '@fluentui/react-icons';

import { useTranslation } from '../i18n/translation';
import { PluginConfigPreview } from './config-preview';
import { PluginDiagnosticsList } from './diagnostics-list';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration, UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle } = fluentComponents;

function DegradedConfigView({
  diagnostics,
  displayName,
  kind,
  config,
}: {
  diagnostics: readonly PluginDiagnosticItem[];
  displayName: string;
  kind: UpstreamKind;
  config: unknown;
}) {
  const { t } = useTranslation();
  const hasErrors = diagnostics.some(item => item.severity === 'error');

  return (
    <div className="grid gap-3">
      <MessageBar intent={hasErrors ? 'error' : 'warning'} layout="multiline">
        <MessageBarBody>
          <MessageBarTitle>{t('plugins.degraded.bannerTitle', { name: displayName })}</MessageBarTitle>
          {t('plugins.degraded.bannerDescription', { kind })}
        </MessageBarBody>
      </MessageBar>
      <PluginDiagnosticsList diagnostics={diagnostics} />
      <PluginConfigPreview label={t('plugins.degraded.configPreview')} value={config} />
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
      kind={kind}
    />
  );

  return {
    kind,
    catalogMode: 'remote',
    defaultName: displayName,
    displayName,
    icon: { kind: 'component', Component: PuzzlePieceRegular },
    canFetchModelCatalog: () => false,
    formatSummary: (_record, t) => t('plugins.degraded.upstreamSummary'),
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
