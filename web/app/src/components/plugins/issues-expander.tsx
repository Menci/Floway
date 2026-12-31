import { DismissCircle24Regular, ErrorCircle24Regular } from '@fluentui/react-icons';

import { type TFunction, useTranslation } from '../../i18n/translation';
import type { PluginIssueDescription } from './format';
import { usePluginSharedStyles } from './styles';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import { SettingsExpander, SettingsExpanderItem } from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { MessageBar, MessageBarBody, MessageBarTitle, Text, makeStyles } from '@floway-dev/web-winui';

const useStyles = makeStyles({
  metaBlock: { display: 'grid', gap: '6px', marginTop: '2px' },
  metaRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', rowGap: '2px' },
  code: { wordBreak: 'break-word' },
  preCompact: {
    margin: 0,
    maxHeight: '160px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--winui-text-fill-secondary)',
  },
});

export function PluginSyncErrorBanner({ syncError }: { readonly syncError: string | null }) {
  const { t } = useTranslation();
  if (syncError === null) return null;
  return (
    <MessageBar intent="error">
      <MessageBarBody>
        <MessageBarTitle>{t('plugins.syncError.title')}</MessageBarTitle>
        {t('plugins.syncError.detail', { message: syncError })}
      </MessageBarBody>
    </MessageBar>
  );
}

export function PluginIssueBanner({ issue }: { readonly issue: PluginIssueDescription | null }) {
  if (issue === null) return null;
  return (
    <MessageBar intent={issue.tone === 'critical' ? 'error' : 'warning'}>
      <MessageBarBody>
        <MessageBarTitle>{issue.title}</MessageBarTitle>
        <InlineMarkdown>{issue.detail}</InlineMarkdown>
      </MessageBarBody>
    </MessageBar>
  );
}

const formatDiagnosticsSummary = (diagnostics: readonly PluginDiagnosticItem[], t: TFunction): string => {
  const errors = diagnostics.filter(item => item.severity === 'error').length;
  const warnings = diagnostics.length - errors;
  return [
    ...(errors > 0 ? [t('plugins.diagnostics.errorCount', { count: errors })] : []),
    ...(warnings > 0 ? [t('plugins.diagnostics.warningCount', { count: warnings })] : []),
  ].join(', ');
};

export function PluginIssuesExpander({ diagnostics }: { readonly diagnostics: readonly PluginDiagnosticItem[] }) {
  const { t } = useTranslation();
  const styles = useStyles();
  const sharedStyles = usePluginSharedStyles();
  if (diagnostics.length === 0) return null;

  const hasErrors = diagnostics.some(item => item.severity === 'error');
  return (
    <SettingsExpander
      contentFlush
      defaultOpen
      description={formatDiagnosticsSummary(diagnostics, t)}
      header={t('plugins.detail.issues')}
      icon={hasErrors ? <DismissCircle24Regular /> : <ErrorCircle24Regular />}
    >
      {diagnostics.map((item, index) => {
        const symbolRef = item.packageName === undefined
          ? undefined
          : item.symbolName === undefined
            ? item.packageName
            : `${item.packageName}#${item.symbolName}`;
        const trimmedDetail = item.detail?.trim() ?? '';
        const hasMultilineDetail = trimmedDetail.includes('\n');
        const inlineDetail = trimmedDetail.length > 0 && !hasMultilineDetail ? trimmedDetail : null;
        return (
          <SettingsExpanderItem
            description={
              <div className={styles.metaBlock}>
                <div className={styles.metaRow}>
                  <Text size={200}>{t(`plugins.diagnostics.side.${item.side}`)}</Text>
                  <span aria-hidden className={sharedStyles.metaPipe}>|</span>
                  <Text className={styles.code} font="monospace" size={200}>{symbolRef ?? item.code}</Text>
                  {inlineDetail !== null && (
                    <>
                      <span aria-hidden className={sharedStyles.metaPipe}>|</span>
                      <Text className={styles.code} font="monospace" size={200}>{inlineDetail}</Text>
                    </>
                  )}
                </div>
                {hasMultilineDetail && (
                  <Text as="pre" block className={styles.preCompact} font="monospace" size={200}>
                    {trimmedDetail}
                  </Text>
                )}
              </div>
            }
            header={item.message}
            key={`${item.side}:${item.code}:${item.packageName ?? ''}:${item.symbolName ?? ''}:${index}`}
          />
        );
      })}
    </SettingsExpander>
  );
}
