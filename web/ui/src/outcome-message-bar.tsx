import { DismissRegular } from '@fluentui/react-icons';
import { Children, type ReactNode } from 'react';

import { useTranslation } from './translation';
import {
  Button,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Tooltip,
} from '@floway-dev/web-winui';

const MessageBarContent = ({ children }: { children: ReactNode }) => {
  const messages = Children.toArray(children);

  return messages.length > 1 ? <div className="winui-message-items">{messages}</div> : messages;
};

// Nothing dismisses this on a timer: it carries a server's own words, which may
// need to be read twice or copied.
export function OutcomeMessageBar({
  action,
  children,
  className,
  intent = 'error',
  layout,
  onDismiss,
  title,
}: {
  action?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
  intent?: 'error' | 'warning' | 'success' | 'info' | undefined;
  layout?: 'auto' | 'multiline' | 'singleline' | undefined;
  onDismiss?: (() => void) | undefined;
  title?: string | undefined;
}) {
  const { t } = useTranslation();
  const dismissLabel = t('ui.dismiss');

  return (
    <MessageBar className={className} intent={intent} {...(layout !== undefined ? { layout } : {})}>
      <MessageBarBody>
        {title && <MessageBarTitle>{title}</MessageBarTitle>}
        <MessageBarContent>{children}</MessageBarContent>
      </MessageBarBody>
      {(action ?? onDismiss) && <MessageBarActions
        containerAction={onDismiss && <Tooltip content={dismissLabel} relationship="label">
          <Button
            appearance="transparent"
            aria-label={dismissLabel}
            icon={<DismissRegular />}
            onClick={onDismiss}
          />
        </Tooltip>}
      >{action}</MessageBarActions>}
    </MessageBar>
  );
}
