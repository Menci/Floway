import { useState, type ComponentProps } from 'react';

import type { ApiResult } from '../api/client';
import { ConfirmDialog, useDialogInvocation, useOutcomeToasts } from '@floway-dev/web-ui';

type Action = Pick<ComponentProps<typeof ConfirmDialog>, 'title' | 'message' | 'actionLabel' | 'actionIntent'> & {
  pendingToast: string;
  successToast: string;
  execute: () => Promise<ApiResult<unknown>>;
};

export const useConfirmedAction = (refresh: () => Promise<void>) => {
  const toasts = useOutcomeToasts();
  const { invocation, isOpen, open, close } = useDialogInvocation<Action>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: Action) => {
    setBusy(true);
    setError(null);
    const handle = toasts.start(action.pendingToast);
    const result = await action.execute();
    setBusy(false);
    if (result.error) {
      handle.settle();
      setError(result.error.message);
      return;
    }
    close();
    handle.succeed(action.successToast);
    await refresh();
  };

  return {
    busy,
    confirm: (action: Action) => {
      setError(null);
      open(action);
    },
    dialog: invocation && <ConfirmDialog
      actionIntent={invocation.value.actionIntent}
      actionLabel={invocation.value.actionLabel}
      busy={busy}
      error={error}
      key={invocation.key}
      message={invocation.value.message}
      onConfirm={() => void run(invocation.value)}
      onDismissError={() => setError(null)}
      onOpenChange={next => { if (!next) close(); }}
      open={isOpen}
      title={invocation.value.title}
    />,
  };
};
