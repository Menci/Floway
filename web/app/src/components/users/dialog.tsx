import { CloudLink24Regular, PersonRibbon24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useCallback, useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';

import { api, callApi } from '../../api/client';
import type { ControlPlaneUser } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { GroupsCombobox, type GroupOption } from '../groups/field';
import { DialogShell, Input, OutcomeMessageBar, useOutcomeToasts, SETTINGS_READOUT_MAX_WIDTH_CLASS, SettingsCard, SettingsSwitch, TruncationTooltip, useDiscardGuard } from '@floway-dev/web-ui';
import {
  Button,
  DialogActions,
  DialogTitle,
  Field,
  MessageBar,
  MessageBarBody,
  Text,
} from '@floway-dev/web-winui';

const EMAIL_MAX_LENGTH = 254;
const emailFormat = z.email();

interface UserFormValues {
  username: string;
  email: string;
  password: string;
  isAdmin: boolean;
  groupIds: number[];
}

interface UserDialogCommonProps {
  actorId: number;
  groups: readonly GroupOption[];
  onOpenChange: (open: boolean) => void;
  open: boolean;
  onSaved: (userId?: number) => Promise<void>;
}

type UserDialogProps = UserDialogCommonProps & (
  | { mode: 'create'; user?: never }
  | { mode: 'edit'; user: ControlPlaneUser; groupIds: readonly number[] }
);

export function UserDialog(props: UserDialogProps) {
  const { actorId, mode, onOpenChange, onSaved } = props;
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const user = props.mode === 'edit' ? props.user : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const schema = useMemo(
    () => z.object({
      username: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/, 'directory.users.validation.username'),
      email: z.string().refine(value => {
        const trimmed = value.trim();
        return trimmed === '' || (trimmed.length <= EMAIL_MAX_LENGTH && emailFormat.safeParse(trimmed).success);
      }, 'directory.users.validation.email'),
      password: z.string().max(1024, 'directory.users.validation.passwordMax'),
      isAdmin: z.boolean(),
      groupIds: z.array(z.number()),
    }).superRefine((value, ctx) => {
      if (mode === 'create' && !value.password) {
        ctx.addIssue({ code: 'custom', message: 'directory.users.validation.passwordRequired', path: ['password'] });
      }
    }),
    [mode],
  );
  const { control, handleSubmit, setValue, formState: { errors } } =
    useForm<UserFormValues>({
      resolver: zodResolver(schema),
      defaultValues: userFormDefaults(user, props.mode === 'edit' ? props.groupIds : []),
    });
  const values = useWatch({ control }) as UserFormValues;
  const adminLocked = props.mode === 'edit' && (props.user.id === 1 || props.user.id === actorId);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { discardConfirmation, requestClose } = useDiscardGuard({ onClose: close, values });

  const save = async (form: UserFormValues) => {
    // disabledFocusable leaves the submit button submittable while saving, so this guard is what makes the second press inert.
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const username = form.username.trim();
      const trimmedEmail = form.email.trim().toLowerCase();
      const email = trimmedEmail === '' ? null : trimmedEmail;
      const handle = toasts.start(t(`directory.users.toast.${mode}.pending`, { username }));
      const result = props.mode === 'create'
        ? await callApi(() => api.api.users.$post({
            json: {
              username,
              email,
              password: form.password,
              isAdmin: form.isAdmin,
              groupIds: form.groupIds,
            },
          }))
        : await callApi(() => api.api.users[':id'].$patch({
            param: { id: String(props.user.id) }, json: {
              username,
              email,
              ...(!adminLocked ? { isAdmin: form.isAdmin } : {}),
              groupIds: form.groupIds,
            },
          }));
      if (result.error) {
        handle.settle();
        setError(result.error.message);
        return;
      }
      onOpenChange(false);
      handle.succeed(t(`directory.users.toast.${mode}.success`, { username }));
      await onSaved(props.mode === 'edit' ? props.user.id : undefined);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>{discardConfirmation}<DialogShell
      width="editor"
      open={props.open}
      actions={
        <DialogActions>
          <Button disabled={saving} onClick={requestClose}>{t('ui.cancel')}</Button>
          <Button appearance="primary" disabledFocusable={saving} type="submit">
            {mode === 'create' ? t('directory.users.actions.create') : t('directory.users.actions.save')}
          </Button>
        </DialogActions>
      }
      onOpenChange={(_, data) => { if (!data.open && !saving) requestClose(); }}
      onSubmit={() => void handleSubmit(save)()}
      title={<DialogTitle>{props.mode === 'create'
        ? t('directory.users.dialog.createTitle')
        : t('directory.users.dialog.editTitle', { username: props.user.username })}</DialogTitle>}
    >
      <Controller
        control={control}
        name="username"
        render={({ field }) => (
          <Field
            hint={errors.username ? undefined : t('directory.users.form.usernameHint')}
            label={t('directory.users.form.username')}
            validationMessage={errors.username?.message ? t(errors.username.message) : undefined}
            validationState={errors.username ? 'error' : 'none'}
          >
            <Input {...field} autoComplete="off" disabled={saving} spellCheck={false} />
          </Field>
        )}
      />
      <Controller
        control={control}
        name="email"
        render={({ field }) => (
          <Field
            label={t('directory.users.form.email')}
            validationMessage={errors.email?.message ? t(errors.email.message) : undefined}
            validationState={errors.email ? 'error' : 'none'}
          >
            <Input {...field} autoComplete="off" disabled={saving} placeholder={t('directory.users.form.emailPlaceholder')} spellCheck={false} type="email" />
          </Field>
        )}
      />
      <Controller
        control={control}
        name="groupIds"
        render={({ field }) => {
          const groupsLabel = t('directory.users.table.groups');
          return (
            <Field label={groupsLabel}>
              <GroupsCombobox
                allSelectedMessage={t('directory.groups.allJoined')}
                disabled={saving}
                groups={props.groups}
                label={groupsLabel}
                onChange={field.onChange}
                placeholder={t('directory.groups.searchJoin')}
                removeLabel={name => t('directory.groups.actions.leave', { name })}
                value={field.value}
              />
            </Field>
          );
        }}
      />
      {mode === 'create' && (
        <Controller
          control={control}
          name="password"
          render={({ field }) => (
            <Field
              label={t('directory.users.form.password')}
              validationMessage={errors.password?.message ? t(errors.password.message) : undefined}
              validationState={errors.password ? 'error' : 'none'}
            >
              <Input {...field} autoComplete="new-password" disabled={saving} type="password" />
            </Field>
          )}
        />
      )}
      {props.mode === 'edit' && props.user.externalIdentity !== null && (
        <SettingsCard
          action={<TruncationTooltip content={props.user.externalIdentity.providerUsername} relationship="label">
            {ref => <Text block className={`text-fui-fg2 ${SETTINGS_READOUT_MAX_WIDTH_CLASS}`} font="monospace" ref={ref} size={200} truncate wrap={false}>{props.user.externalIdentity!.providerUsername}</Text>}
          </TruncationTooltip>}
          description={t('directory.users.form.singleSignOnDescription')}
          header={t('directory.users.form.singleSignOn')}
          icon={<CloudLink24Regular />}
        />
      )}
      <SettingsCard
        action={<SettingsSwitch
          checked={values.isAdmin}
          disabled={saving || adminLocked}
          label={t('directory.users.form.administrator')}
          onChange={checked => setValue('isAdmin', checked, { shouldValidate: true })}
        />}
        description={adminLocked
          ? t(props.mode === 'edit' && props.user.id === 1 ? 'directory.users.form.userOneLocked' : 'directory.users.form.selfLocked')
          : t('directory.users.form.administratorDescription')}
        header={t('directory.users.form.administrator')}
        icon={<PersonRibbon24Regular />}
      />
      {/* A new user holds no rule of their own, so without a group a
          non-administrator starts with no upstream at all. */}
      {mode === 'create' && !values.isAdmin && values.groupIds.length === 0 && (
        <MessageBar intent="warning"><MessageBarBody>{t('directory.users.createdWithoutAccess')}</MessageBarBody></MessageBar>
      )}
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    </DialogShell></>
  );
}

const userFormDefaults = (user: ControlPlaneUser | null, groupIds: readonly number[]): UserFormValues => {
  return {
    username: user?.username ?? '',
    email: user?.email ?? '',
    password: '',
    isAdmin: user?.isAdmin ?? false,
    groupIds: [...groupIds],
  };
};
