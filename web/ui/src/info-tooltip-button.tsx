import { Info16Regular } from '@fluentui/react-icons';
import type { ComponentProps, ReactElement, ReactNode } from 'react';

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
  icon,
  label,
  positioning = DEFAULT_POSITIONING,
}: {
  className?: string | undefined;
  content: ReactNode;
  contentClassName?: string | undefined;
  icon?: ReactElement | undefined;
  label: string;
  positioning?: ComponentProps<typeof Tooltip>['positioning'];
}) {
  const styles = useStyles();
  return (
    <Tooltip
      content={contentClassName === undefined ? { children: content } : { className: contentClassName, children: content }}
      positioning={positioning}
      relationship="description"
    >
      <Button
        appearance="subtle"
        aria-label={label}
        className={mergeClasses(styles.button, className)}
        icon={icon ?? <Info16Regular />}
        size="small"
        type="button"
      />
    </Tooltip>
  );
}
