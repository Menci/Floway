import { useCallback, useRef, useState } from 'react';

import { ConfirmDialog } from './confirm-dialog';
import { useTranslation } from './translation';
import { useDialogInvocation } from './use-dialog-invocation';
import { canonicalJson } from '@floway-dev/web-lib';

/**
 * Answers every dismissal of a dialog that holds a draft. Esc, the scrim and
 * Cancel all route through `requestClose`, so none of them can be a control
 * that does nothing when pressed, and none of them can throw away an edit the
 * operator has not been asked about.
 *
 * Dirtiness is the draft against the draft this dialog opened with, not
 * react-hook-form's own `isDirty`: these forms write most of their fields
 * through `setValue`, which leaves that flag saying whatever the last caller
 * remembered to ask for. Each dialog is mounted per invocation, so the values
 * of the first render are the ones it opened with. An editor that clears an
 * optional field removes its key, so restoring the field writes the key back
 * in a new position; the comparison ignores key order.
 */
export const useDiscardGuard = <T,>({ onClose, values }: { onClose: () => void; values: T }) => {
  const { t } = useTranslation();
  const prompt = useDialogInvocation<void>();
  const afterExit = useRef<(() => void) | null>(null);
  const [openedWith] = useState(() => canonicalJson(values));
  const dirty = canonicalJson(values) !== openedWith;

  const requestClose = useCallback(() => {
    if (!dirty) return onClose();
    // A controlled confirmation has no Fluent trigger to restore focus to.
    // Without focus in the editor, the modalizer keeps it hidden from keyboard navigation.
    const origin = document.activeElement;
    afterExit.current = origin instanceof HTMLElement ? () => origin.focus() : null;
    prompt.open();
  }, [dirty, onClose, prompt]);

  // Closing the guarded dialog in the same commit that closes this one would
  // unmount the surface mid-exit, so the discard is done from the exit.
  const discardConfirmation = prompt.invocation && <ConfirmDialog
    actionLabel={t('ui.discard.discard')}
    cancelLabel={t('ui.discard.keep')}
    key={prompt.invocation.key}
    message={t('ui.discard.message')}
    onConfirm={() => { afterExit.current = onClose; prompt.close(); }}
    onExited={() => {
      const action = afterExit.current;
      afterExit.current = null;
      action?.();
    }}
    onOpenChange={open => { if (!open) prompt.close(); }}
    open={prompt.isOpen}
    title={t('ui.discard.title')}
  />;

  return { discardConfirmation, requestClose };
};
