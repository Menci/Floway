import { Info16Regular } from '@fluentui/react-icons';
import type { ReactNode } from 'react';

import { Button, Tooltip, makeStyles, mergeClasses } from '@floway-dev/web-winui';

const DEFAULT_POSITIONING = { position: 'after', align: 'top' } as const;

const useStyles = makeStyles({
  button: {
    color: 'var(--winui-text-fill-secondary)',
    flexShrink: 0,
    marginBlock: '-2px',
  },
});

export function InfoTooltipButton({
  className,
  content,
  contentClassName,
  label,
}: {
  className?: string | undefined;
  content: ReactNode;
  contentClassName?: string | undefined;
  label: string;
}) {
  const styles = useStyles();
  return (
    <Tooltip
      content={contentClassName === undefined ? { children: content } : { className: contentClassName, children: content }}
      positioning={DEFAULT_POSITIONING}
      relationship="description"
    >
      <Button
        appearance="subtle"
        aria-label={label}
        className={mergeClasses(styles.button, className)}
        icon={<Info16Regular />}
        size="small"
        type="button"
      />
    </Tooltip>
  );
}
