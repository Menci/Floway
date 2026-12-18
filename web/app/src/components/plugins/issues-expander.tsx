import { DismissCircle24Regular, ErrorCircle24Regular } from '@fluentui/react-icons';

import { type TFunction, useTranslation } from '../../i18n/translation';
import { usePluginSharedStyles } from './styles';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import { SettingsExpander, SettingsExpanderItem } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text, makeStyles } = fluentComponents;

const useStyles = makeStyles({
  metaBlock: {
    display: 'grid',
    gap: '6px',
    marginTop: '2px',
  },
  metaRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    rowGap: '2px',
  },
  code: {
    wordBreak: 'break-word',
  },
  preCompact: {
    margin: 0,
    maxHeight: '160px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--winui-text-fill-secondary)',
  },
});

const formatDiagnosticsSummary = (
  diagnostics: readonly PluginDiagnosticItem[],
  t: TFunction,
): string => {
  let errors = 0;
  let warnings = 0;
  for (const item of diagnostics) {
    if (item.severity === 'error') errors += 1;
    else warnings += 1;
  }
  const parts: string[] = [];
  if (errors > 0) parts.push(t('plugins.diagnostics.errorCount', { count: errors }));
  if (warnings > 0) parts.push(t('plugins.diagnostics.warningCount', { count: warnings }));
  return parts.join(', ');
};

export function PluginIssuesExpander({
  diagnostics,
}: {
  diagnostics: readonly PluginDiagnosticItem[];
}) {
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
                  <Text className={styles.code} font="monospace" size={200}>
                    {symbolRef ?? item.code}
                  </Text>
                  {inlineDetail !== null && (
                    <>
                      <span aria-hidden className={sharedStyles.metaPipe}>|</span>
                      <Text className={styles.code} font="monospace" size={200}>
                        {inlineDetail}
                      </Text>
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
