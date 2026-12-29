import { PersonPasskey20Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { api, callApi } from '../../api/client';
import type { ControlPlaneUser } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { usePasskeyUiVariantStore } from '../../stores/passkey-ui-variant-store';
import {
  Checkbox,
  ConfirmDialog,
  DialogShell,
  Input,
  OutcomeMessageBar,
  useDangerActionClasses,
  useDiscardGuard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, DialogActions, DialogTitle, Field, Text } from '@floway-dev/web-winui';

interface PasswordFormValues {
  password: string;
  confirmation: string;
}

export function PasswordDialog({ onOpenChange, open, onSaved, user }: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: () => Promise<void>;
  user: ControlPlaneUser;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const dangerButtonClasses = useDangerActionClasses();
  const adminVariant = usePasskeyUiVariantStore(state => state.admin);
  const [saving, setSaving] = useState(false);
  const [removingPasskeys, setRemovingPasskeys] = useState(false);
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetPasswordChecked, setResetPasswordChecked] = useState(true);
  const [removePasskeysChecked, setRemovePasskeysChecked] = useState(false);

  const isCheckboxMode = adminVariant === 'checkbox-dialog';
  const isSplitMode = adminVariant === 'split-dialog';
  const shouldValidatePassword = !isCheckboxMode || resetPasswordChecked;

  const schema = useMemo(() => z.object({
    password: z.string().max(1024, 'directory.users.validation.passwordMax'),
    confirmation: z.string(),
  }).superRefine((value, ctx) => {
    if (!shouldValidatePassword) return;
    if (value.password.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'directory.users.validation.passwordRequired', path: ['password'] });
    }
    if (value.password !== value.confirmation) {
      ctx.addIssue({ code: 'custom', message: 'directory.users.validation.passwordMismatch', path: ['confirmation'] });
    }
  }), [shouldValidatePassword]);

  const { control, handleSubmit, formState: { errors } } = useForm<PasswordFormValues>({
    resolver: zodResolver(schema),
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
    if (isCheckboxMode && !resetPasswordChecked && !removePasskeysChecked) {
      setError(t('directory.users.passkeys.selectActionRequired'));
      return;
    }

    const body: { password?: string; removePasskeys?: boolean } = {};
    if (!isCheckboxMode || resetPasswordChecked) body.password = form.password;
    if (isCheckboxMode && removePasskeysChecked) body.removePasskeys = true;

    setSaving(true);
    setError(null);
    try {
      const toastKey = body.removePasskeys && body.password === undefined
        ? 'removePasskeys'
        : body.removePasskeys
          ? 'credentials'
          : 'password';
      const handle = toasts.start(t(`directory.users.toast.${toastKey}.pending`, { username: user.username }));
      const result = await callApi(() => api.api.users[':id'].$patch({
        param: { id: String(user.id) },
        json: body,
      }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t(`directory.users.toast.${toastKey}.success`, { username: user.username }));
      await onSaved();
    } finally {
      setSaving(false);
    }
  };

  const handleStandaloneRemovePasskeys = async () => {
    if (busy || user.passkeyCount === 0) return;
    setRemovingPasskeys(true);
    setError(null);
    try {
      const handle = toasts.start(t('directory.users.toast.removePasskeys.pending', { username: user.username }));
      const result = await callApi(() => api.api.users[':id'].$patch({
        param: { id: String(user.id) },
        json: { removePasskeys: true },
      }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      setConfirmRemoveOpen(false);
      onOpenChange(false);
      handle.succeed(t('directory.users.toast.removePasskeys.success', { username: user.username }));
      await onSaved();
    } finally {
      setRemovingPasskeys(false);
    }
  };

  const titleKey = isCheckboxMode || isSplitMode
    ? 'directory.users.dialog.credentialsTitle'
    : 'directory.users.dialog.passwordTitle';

  const submitLabel = isCheckboxMode
    ? t('directory.users.passkeys.saveCredentials')
    : t('directory.users.actions.save');

  const passwordFields = (
    <>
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
    </>
  );

  return (
    <>
      {discardConfirmation}
      <ConfirmDialog
        actionIntent="danger"
        actionLabel={t('directory.users.passkeys.removeConfirmAction')}
        busy={removingPasskeys}
        message={t('directory.users.passkeys.removeConfirmMessage', { count: user.passkeyCount, username: user.username })}
        onConfirm={() => void handleStandaloneRemovePasskeys()}
        onOpenChange={nextOpen => { if (!nextOpen && !removingPasskeys) setConfirmRemoveOpen(false); }}
        open={confirmRemoveOpen}
        title={t('directory.users.passkeys.removeConfirmTitle', { username: user.username })}
      />
      <DialogShell
        open={open}
        actions={<DialogActions>
          <Button disabled={busy} onClick={requestClose}>{t('ui.cancel')}</Button>
          <Button
            appearance="primary"
            disabled={isCheckboxMode && !resetPasswordChecked && !removePasskeysChecked}
            disabledFocusable={busy}
            type="submit"
          >
            {submitLabel}
          </Button>
        </DialogActions>}
        onOpenChange={(_, data) => { if (!data.open && !busy) requestClose(); }}
        onSubmit={() => void handleSubmit(save)()}
        title={<DialogTitle>{t(titleKey, { username: user.username })}</DialogTitle>}
      >
        {isCheckboxMode && (
          <div className="grid gap-2">
            <Checkbox
              checked={resetPasswordChecked}
              disabled={busy}
              label={t('directory.users.passkeys.resetPasswordOption')}
              onChange={(_, data) => {
                setResetPasswordChecked(Boolean(data.checked));
                setError(null);
              }}
            />
            {resetPasswordChecked && (
              <div className="grid gap-3 pl-7">
                {passwordFields}
              </div>
            )}

            <Checkbox
              checked={removePasskeysChecked}
              disabled={busy || user.passkeyCount === 0}
              label={user.passkeyCount > 0
                ? t('directory.users.passkeys.removePasskeysOption', { count: user.passkeyCount })
                : t('directory.users.passkeys.removePasskeysEmpty')}
              onChange={(_, data) => {
                setRemovePasskeysChecked(Boolean(data.checked));
                setError(null);
              }}
            />
            {removePasskeysChecked && (
              <Text className="pl-7 text-fui-fg2" size={200}>
                {t('directory.users.passkeys.removePasskeysDescription')}
              </Text>
            )}
          </div>
        )}

        {!isCheckboxMode && passwordFields}

        {isSplitMode && (
          <div className="mt-2 pt-3 border-t border-t-solid border-fui-divider grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="grid gap-0.5">
                <span className="inline-flex items-center gap-1.5">
                  <PersonPasskey20Regular aria-hidden />
                  <Text size={300} weight="semibold">{t('directory.users.passkeys.sectionTitle')}</Text>
                </span>
                <Text className="text-fui-fg2" size={200}>
                  {user.passkeyCount > 0
                    ? t('directory.users.passkeys.count', { count: user.passkeyCount })
                    : t('directory.users.passkeys.none')}
                </Text>
              </div>
              <Button
                className={user.passkeyCount > 0 ? dangerButtonClasses.button : undefined}
                disabled={busy || user.passkeyCount === 0}
                onClick={() => setConfirmRemoveOpen(true)}
                type="button"
              >
                {t('directory.users.passkeys.removeButton')}
              </Button>
            </div>
            {user.passkeyCount > 0 && (
              <Text className="text-fui-fg2" size={200}>
                {t('directory.users.passkeys.removePasskeysDescription')}
              </Text>
            )}
          </div>
        )}

        {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
      </DialogShell>
    </>
  );
}
