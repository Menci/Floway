import { fluentComponents } from '@floway-dev/web-winui';

const { makeStyles } = fluentComponents;

export const usePluginSharedStyles = makeStyles({
  disabledIcon: {
    color: 'var(--winui-text-fill-secondary)',
  },
  criticalTone: {
    color: 'var(--winui-system-fill-critical)',
  },
  cautionTone: {
    color: 'var(--winui-system-fill-caution)',
  },
  metaPipe: {
    color: 'var(--winui-text-fill-tertiary)',
    flexShrink: 0,
    marginInline: '8px',
    userSelect: 'none',
  },
});
