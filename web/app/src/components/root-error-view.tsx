import { isRouteErrorResponse } from 'react-router';

import { useTranslation } from '../i18n/translation';
import { useSourceMappedStack } from '@floway-dev/web-lib';
import { ErrorShell, ErrorStack } from '@floway-dev/web-ui';
import { Button, Spinner } from '@floway-dev/web-winui';

export default function RootErrorView({ error }: { error: unknown }) {
  const { t } = useTranslation();
  let message = t('common.errors.unexpectedTitle');
  let details = t('common.errors.unexpectedDescription');
  let rawStack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? '404' : t('common.errors.title');
    details =
      error.status === 404
        ? t('common.errors.notFound')
        : error.statusText || details;
  } else if (error instanceof Error) {
    details = error.message;
    rawStack = error.stack;
  }

  const restoration = useSourceMappedStack(rawStack);
  const stack = restoration.stack;
  // While the trace is the minified one, the sentence the trace replaced is
  // given over to saying so. The row is declared on a span of our own: Fluent's
  // Text carries a `display` atom of the same weight, and Griffel injects at
  // runtime, so a rule on the Text itself always loses the tie.
  const note = restoration.status === 'loading'
    ? (
        <span className="inline-flex items-center gap-2 align-middle">
          {/* The message slot is a paragraph, which may hold no `div`. */}
          <Spinner as="span" size="tiny" />
          {t('common.errors.sourceMapLoading')}
        </span>
      )
    : restoration.status === 'failed'
      ? t('common.errors.sourceMapFailed')
      : undefined;

  return (
    <ErrorShell
      action={
        <>
          {/* A reload, not a router navigation: whatever failed may have left
              app state or modules in a shape a navigation would keep. */}
          <Button appearance="primary" onClick={() => window.location.reload()}>
            {t('common.errors.refresh')}
          </Button>
          <Button onClick={() => window.history.back()}>{t('common.errors.back')}</Button>
        </>
      }
      message={stack ? note : details}
      title={message}
    >
      {stack && <ErrorStack>{stack}</ErrorStack>}
    </ErrorShell>
  );
}
