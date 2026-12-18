import { Code24Regular } from '@fluentui/react-icons';

import { useTranslation } from '../../i18n/translation';
import { usePluginSharedStyles } from './styles';
import { SettingsExpander } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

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
  const styles = usePluginSharedStyles();

  return (
    <SettingsExpander contentFlush header={t('plugins.degraded.configPreview')} icon={<Code24Regular />}>
      <Text as="pre" block className={styles.preScrollbox} font="monospace" size={200}>
        {formatJsonPreview(value)}
      </Text>
    </SettingsExpander>
  );
}
