import type { PluginIssueTone } from './format';
import { makeStyles } from '@floway-dev/web-winui';

export const usePluginSharedStyles = makeStyles({
  disabledIcon: { color: 'var(--winui-text-fill-secondary)' },
  criticalTone: { color: 'var(--winui-system-fill-critical)' },
  cautionTone: { color: 'var(--winui-system-fill-caution)' },
  metaPipe: {
    color: 'var(--winui-text-fill-tertiary)',
    flexShrink: 0,
    marginInline: '8px',
    userSelect: 'none',
  },
});

export const pluginIconToneClass = (
  styles: ReturnType<typeof usePluginSharedStyles>,
  enabled: boolean,
  tone: PluginIssueTone | null | undefined,
): string | undefined => {
  if (!enabled) return styles.disabledIcon;
  if (tone === 'critical') return styles.criticalTone;
  if (tone === 'caution') return styles.cautionTone;
  return undefined;
};
