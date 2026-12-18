import { fluentComponents } from '@floway-dev/web-winui';

const { makeStyles } = fluentComponents;

export const usePluginSharedStyles = makeStyles({
  disabledIcon: {
    color: 'var(--winui-text-fill-secondary)',
  },
  criticalIcon: {
    color: 'var(--winui-system-fill-critical)',
  },
  cautionIcon: {
    color: 'var(--winui-system-fill-caution)',
  },
  criticalText: {
    color: 'var(--winui-system-fill-critical)',
  },
  cautionText: {
    color: 'var(--winui-system-fill-caution)',
  },
  metaPipe: {
    color: 'var(--winui-text-fill-tertiary)',
    flexShrink: 0,
    marginInline: '8px',
    userSelect: 'none',
  },
  preScrollbox: {
    margin: 0,
    maxHeight: '280px',
    overflow: 'auto',
    padding: '12px 16px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--winui-text-fill-secondary)',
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
