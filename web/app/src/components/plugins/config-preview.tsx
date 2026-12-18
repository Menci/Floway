import { Code24Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { SettingsExpander } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text, makeStyles } = fluentComponents;

const useStyles = makeStyles({
  preScrollbox: {
    margin: 0,
    maxHeight: '280px',
    overflow: 'auto',
    padding: '12px 16px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--winui-text-fill-secondary)',
  },
});

const formatJsonPreview = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
};

export function PluginConfigPreview({
  value,
}: {
  value: unknown;
}) {
  const { t } = useTranslation();
  const styles = useStyles();

  return (
    <SettingsExpander contentFlush header={t('plugins.degraded.configPreview')} icon={<Code24Regular />}>
      <Text as="pre" block className={styles.preScrollbox} font="monospace" size={200}>
        {formatJsonPreview(value)}
      </Text>
    </SettingsExpander>
  );
}
