import { DismissCircle24Regular, ErrorCircle24Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { formatDiagnosticsSummary, PluginDiagnosticsList } from './diagnostics-list';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import { SettingsExpander } from '@floway-dev/web-ui';

export function PluginIssuesExpander({
  defaultOpen = true,
  diagnostics,
}: {
  defaultOpen?: boolean | undefined;
  diagnostics: readonly PluginDiagnosticItem[];
}) {
  const { t } = useTranslation();

  if (diagnostics.length === 0) return null;

  const hasErrors = diagnostics.some(item => item.severity === 'error');

  return (
    <SettingsExpander
      contentFlush
      defaultOpen={defaultOpen}
      description={formatDiagnosticsSummary(diagnostics, t)}
      header={t('plugins.detail.issues')}
      icon={hasErrors ? <DismissCircle24Regular /> : <ErrorCircle24Regular />}
    >
      <PluginDiagnosticsList diagnostics={diagnostics} />
    </SettingsExpander>
  );
}
