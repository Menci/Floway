import { PersonPasskey24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useRef, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { api, callApi } from '../../api/client';
import type { ControlPlaneUser } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import {
  ConfirmDialog,
  DialogShell,
  Input,
  OutcomeMessageBar,
  SettingsCard,
  useDangerActionClasses,
  useDiscardGuard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field } from '@floway-dev/web-winui';

interface PasswordFormValues {
  password: string;
  confirmation: string;
}

const passwordSchema = z.object({
  password: z
    .string()
    .min(1, 'directory.users.validation.passwordRequired')
    .max(1024, 'directory.users.validation.passwordMax'),
  confirmation: z.string(),
}).refine(value => value.password === value.confirmation, {
  message: 'directory.users.validation.passwordMismatch',
  path: ['confirmation'],
});

export function PasswordDialog({ onOpenChange, open, onSaved, user }: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: () => Promise<void>;
  user: ControlPlaneUser;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const dangerButtonClasses = useDangerActionClasses();
  const [saving, setSaving] = useState(false);
  const [removingPasskeys, setRemovingPasskeys] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const removedPasskeysRef = useRef(false);

  const { control, handleSubmit, formState: { errors } } = useForm<PasswordFormValues>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { password: '', confirmation: '' },
  });
  // useWatch is typed DeepPartial, but both fields have a default.
  const values = useWatch({ control }) as PasswordFormValues;
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({ onClose: close, values });

  const busy = saving || removingPasskeys;

  const save = async (form: PasswordFormValues) => {
    // disabledFocusable leaves the submit button able to resubmit the form, so the guard is what makes a second press inert.
    if (busy) return;
    setSaving(true);
    setError(null);
    try {
      const handle = toasts.start(t('directory.users.toast.password.pending', { username: user.username }));
      const result = await callApi(() => api.api.users[':id'].$patch({
        param: { id: String(user.id) },
        json: { password: form.password },
      }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t('directory.users.toast.password.success', { username: user.username }));
      await onSaved();
    } finally {
      setSaving(false);
    }
  };

  const handleRemovePasskeys = async () => {
    if (busy || user.passkeyCount === 0) return;
    setRemovingPasskeys(true);
    setRemoveError(null);
    try {
      const handle = toasts.start(t('directory.users.toast.removePasskeys.pending', { username: user.username }));
      const result = await callApi(() => api.api.users[':id'].$patch({
        param: { id: String(user.id) },
        json: { removePasskeys: true },
      }));
      if (result.error) {
        handle.settle();
        setRemoveError(result.error.message);
        return;
      }
      removedPasskeysRef.current = true;
      setConfirmRemoveOpen(false);
      handle.succeed(t('directory.users.toast.removePasskeys.success', { username: user.username }));
      await onSaved();
    } finally {
      setRemovingPasskeys(false);
    }
  };

  return (
    <>
      {discardConfirmation}
      <ConfirmDialog
        actionIntent="danger"
        actionLabel={t('directory.users.passkeys.removeConfirmAction', { count: user.passkeyCount })}
        busy={removingPasskeys}
        error={removeError}
        message={t('directory.users.passkeys.removeConfirmMessage', { count: user.passkeyCount, username: user.username })}
        onConfirm={() => void handleRemovePasskeys()}
        onDismissError={() => setRemoveError(null)}
        onExited={() => {
          if (!removedPasskeysRef.current) return;
          removedPasskeysRef.current = false;
          onOpenChange(false);
        }}
        onOpenChange={nextOpen => {
          if (!nextOpen && !removingPasskeys) {
            setConfirmRemoveOpen(false);
            setRemoveError(null);
          }
        }}
        open={confirmRemoveOpen}
        title={t('directory.users.passkeys.removeConfirmTitle', { count: user.passkeyCount, username: user.username })}
      />
      <DialogShell
        open={open}
        actions={<DialogActions>
          <Button disabled={busy} onClick={requestClose}>{t('ui.cancel')}</Button>
          <Button appearance="primary" disabledFocusable={busy} type="submit">
            {t('directory.users.actions.resetPassword')}
          </Button>
        </DialogActions>}
        onOpenChange={(_, data) => { if (!data.open && !busy) requestClose(); }}
        onSubmit={() => void handleSubmit(save)()}
        title={<DialogTitle>{t('directory.users.dialog.credentialsTitle', { username: user.username })}</DialogTitle>}
      >
        <Controller control={control} name="password" render={({ field }) => (
          <Field
            label={t('directory.users.form.newPassword')}
            validationMessage={errors.password?.message ? t(errors.password.message) : undefined}
            validationState={errors.password ? 'error' : 'none'}
          >
            <Input {...field} autoComplete="new-password" disabled={busy} type="password" />
          </Field>
        )} />
        <Controller control={control} name="confirmation" render={({ field }) => (
          <Field
            label={t('directory.users.form.confirmPassword')}
            validationMessage={errors.confirmation?.message ? t(errors.confirmation.message) : undefined}
            validationState={errors.confirmation ? 'error' : 'none'}
          >
            <Input {...field} autoComplete="new-password" disabled={busy} type="password" />
          </Field>
        )} />

        <div className="border-t border-t-solid border-fui-divider" role="separator" />

        <SettingsCard
          action={user.passkeyCount > 0 ? (
            <Button
              className={dangerButtonClasses.button}
              disabled={busy}
              onClick={() => {
                setRemoveError(null);
                setConfirmRemoveOpen(true);
              }}
              type="button"
            >
              {t('directory.users.passkeys.removeButton', { count: user.passkeyCount })}
            </Button>
          ) : undefined}
          description={user.passkeyCount > 0
            ? t('directory.users.passkeys.cardDescription', { count: user.passkeyCount })
            : t('directory.users.passkeys.none')}
          header={t('directory.users.passkeys.sectionTitle')}
          icon={<PersonPasskey24Regular />}
        />

        {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
      </DialogShell>
    </>
  );
}
