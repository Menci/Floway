import {
  Add20Regular,
  DeleteRegular,
  EditRegular,
  Key24Regular,
  PersonPasskey24Regular,
} from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';

import {
  deleteOwnPasskey,
  renameOwnPasskey,
  type PasskeyListResponse,
  type PasskeyRecord,
} from '../../api/passkeys';
import {
  isPasskeySupportedInBrowser,
  registerPasskey,
  syncPasskeySignal,
} from '../../auth/passkey';
import { useTranslation } from '../../i18n/translation';
import { useAuthStore } from '../../stores/auth-store';
import { usePasskeyUiVariantStore } from '../../stores/passkey-ui-variant-store';
import { PASSKEY_NAME_MAX_LENGTH } from '@floway-dev/gateway-contracts';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, shortDate } from '@floway-dev/web-lib';
import {
  ConfirmDialog,
  DialogShell,
  Input,
  OutcomeMessageBar,
  SETTINGS_SECTION_HEADER_CLASS,
  SectionHeader,
  SettingsCard,
  SettingsExpander,
  SettingsExpanderItem,
  StatusBadge,
  TooltipIconButton,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import {
  Button,
  DialogActions,
  DialogTitle,
  Field,
  Spinner,
  Text,
  Tooltip,
} from '@floway-dev/web-winui';

interface PasskeyNameForm {
  name: string;
}

const addPasskeySchema = z.object({
  name: z.string().trim().max(PASSKEY_NAME_MAX_LENGTH, 'settings.account.passkeys.validation.nameMax'),
});

const renamePasskeySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'settings.account.passkeys.validation.nameRequired')
    .max(PASSKEY_NAME_MAX_LENGTH, 'settings.account.passkeys.validation.nameMax'),
});

const formatCountLabel = (
  count: number,
  t: ReturnType<typeof useTranslation>['t'],
): string => (count === 0 ? t('settings.account.passkeys.notSet') : t('settings.account.passkeys.count', { count }));

function PasskeyMetadata({ passkey }: { passkey: PasskeyRecord }) {
  const { t } = useTranslation();
  const locale = useLocale();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-fui-fg2">
      <StatusBadge tone={passkey.backedUp ? 'success' : 'neutral'}>
        {t(passkey.backedUp ? 'settings.account.passkeys.synced' : 'settings.account.passkeys.singleDevice')}
      </StatusBadge>
      <Tooltip content={dateTime(passkey.createdAt, locale)} relationship="description">
        <Text size={200} className="text-fui-fg2">
          {t('settings.account.passkeys.createdAt', { date: shortDate(passkey.createdAt, locale) })}
        </Text>
      </Tooltip>
      <Text size={200} className="text-fui-fg3">/</Text>
      {passkey.lastUsedAt !== null ? (
        <Tooltip content={dateTime(passkey.lastUsedAt, locale)} relationship="description">
          <Text size={200} className="text-fui-fg2">
            {t('settings.account.passkeys.lastUsedAt', { date: shortDate(passkey.lastUsedAt, locale) })}
          </Text>
        </Tooltip>
      ) : (
        <Text size={200} className="text-fui-fg3">
          {t('settings.account.passkeys.neverUsed')}
        </Text>
      )}
    </div>
  );
}

function AddPasskeyDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (passkey: PasskeyRecord) => void;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<PasskeyNameForm>({
    resolver: zodResolver(addPasskeySchema),
    defaultValues: { name: '' },
  });

  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setError(null);
  }

  useEffect(() => {
    if (!open) {
      reset({ name: '' });
    }
  }, [open, reset]);

  const submit = async (values: PasskeyNameForm) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await registerPasskey(values.name);
    setSubmitting(false);
    if (result.status === 'cancelled') return;
    if (result.status === 'error') {
      setError(result.messageKey ? t(result.messageKey) : (result.message ?? t('settings.account.passkeys.errors.failed')));
      return;
    }
    onAdded(result.passkey);
    toasts.succeed(t('settings.account.passkeys.addDialog.success'));
    onOpenChange(false);
  };

  return (
    <DialogShell
      actions={
        <DialogActions>
          <Button disabled={submitting} onClick={() => onOpenChange(false)}>{t('ui.cancel')}</Button>
          <Button
            appearance="primary"
            disabledFocusable={submitting}
            icon={submitting ? <Spinner size="tiny" /> : undefined}
            type="submit"
          >
            {t('settings.account.passkeys.addDialog.submit')}
          </Button>
        </DialogActions>
      }
      onOpenChange={(_, data) => { if (!data.open && !submitting) onOpenChange(false); }}
      onSubmit={() => void handleSubmit(submit)()}
      open={open}
      surfaceClassName="!w-[min(430px,calc(100vw-48px))]"
      title={<DialogTitle>{t('settings.account.passkeys.addDialog.title')}</DialogTitle>}
    >
      <Controller
        control={control}
        name="name"
        render={({ field }) => (
          <Field
            hint={errors.name ? undefined : t('settings.account.passkeys.addDialog.nameHint')}
            label={t('settings.account.passkeys.addDialog.nameLabel')}
            validationMessage={errors.name?.message ? t(errors.name.message, { max: PASSKEY_NAME_MAX_LENGTH }) : undefined}
            validationState={errors.name ? 'error' : 'none'}
          >
            <Input
              {...field}
              autoFocus
              disabled={submitting}
              maxLength={PASSKEY_NAME_MAX_LENGTH}
              placeholder={t('settings.account.passkeys.addDialog.namePlaceholder')}
            />
          </Field>
        )}
      />
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    </DialogShell>
  );
}

function RenamePasskeyDialog({
  passkey,
  onClose,
  onRenamed,
}: {
  passkey: PasskeyRecord | null;
  onClose: () => void;
  onRenamed: (passkey: PasskeyRecord) => void;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<PasskeyNameForm>({
    resolver: zodResolver(renamePasskeySchema),
    defaultValues: { name: passkey?.name ?? '' },
  });

  const [prevPasskey, setPrevPasskey] = useState(passkey);
  if (prevPasskey !== passkey) {
    setPrevPasskey(passkey);
    setError(null);
  }

  useEffect(() => {
    reset({ name: passkey?.name ?? '' });
  }, [passkey, reset]);

  const submit = async (values: PasskeyNameForm) => {
    if (!passkey || saving) return;
    setSaving(true);
    setError(null);
    const result = await renameOwnPasskey(passkey.id, values.name.trim());
    setSaving(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    onRenamed(result.data.passkey);
    toasts.succeed(t('settings.account.passkeys.renameDialog.success'));
    onClose();
  };

  return (
    <DialogShell
      actions={
        <DialogActions>
          <Button disabled={saving} onClick={onClose}>{t('ui.cancel')}</Button>
          <Button appearance="primary" disabledFocusable={saving} type="submit">
            {t('settings.account.passkeys.renameDialog.save')}
          </Button>
        </DialogActions>
      }
      onOpenChange={(_, data) => { if (!data.open && !saving) onClose(); }}
      onSubmit={() => void handleSubmit(submit)()}
      open={passkey !== null}
      surfaceClassName="!w-[min(430px,calc(100vw-48px))]"
      title={<DialogTitle>{t('settings.account.passkeys.renameDialog.title')}</DialogTitle>}
    >
      <Controller
        control={control}
        name="name"
        render={({ field }) => (
          <Field
            label={t('settings.account.passkeys.renameDialog.nameLabel')}
            validationMessage={errors.name?.message ? t(errors.name.message, { max: PASSKEY_NAME_MAX_LENGTH }) : undefined}
            validationState={errors.name ? 'error' : 'none'}
          >
            <Input {...field} autoFocus disabled={saving} maxLength={PASSKEY_NAME_MAX_LENGTH} />
          </Field>
        )}
      />
      {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
    </DialogShell>
  );
}

export function AccountPasskeysSlot({
  initialData,
  loadError,
  placement,
}: {
  initialData: PasskeyListResponse | null;
  loadError: string | null;
  placement: 'account-cards' | 'standalone-section';
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const replacePasskeyCount = useAuthStore(state => state.replacePasskeyCount);
  const variant = usePasskeyUiVariantStore(state => state.account);

  const [prevInitialData, setPrevInitialData] = useState(initialData);
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>(() => initialData?.passkeys ?? []);
  if (prevInitialData !== initialData) {
    setPrevInitialData(initialData);
    setPasskeys(initialData?.passkeys ?? []);
  }
  const [addOpen, setAddOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [renaming, setRenaming] = useState<PasskeyRecord | null>(null);
  const [deleting, setDeleting] = useState<PasskeyRecord | null>(null);
  const [busyDelete, setBusyDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (initialData?.signal) {
      void syncPasskeySignal(initialData.signal);
    }
  }, [initialData]);

  // Only render in the slot matching the selected variant so the card stays in
  // the Account stack for variants A & B and moves to a dedicated section for C.
  const shouldRenderHere = placement === 'standalone-section'
    ? variant === 'section'
    : variant !== 'section';
  if (!shouldRenderHere) return null;

  const originState = initialData?.originState ?? null;
  const browserSupported = isPasskeySupportedInBrowser();
  const originMismatch = originState?.ready === true
    && typeof window !== 'undefined'
    && window.location.origin !== originState.origin;

  const unavailableReason: string | null = (() => {
    if (!browserSupported) return t('settings.account.passkeys.unavailable.unsupportedBrowser');
    if (originState === null) return null;
    if (!originState.ready) {
      return originState.reason === 'ip-address'
        ? t('settings.account.passkeys.unavailable.ipOrigin')
        : t('settings.account.passkeys.unavailable.missingOrigin');
    }
    if (originMismatch) {
      return t('settings.account.passkeys.unavailable.originMismatch', { origin: originState.origin });
    }
    return null;
  })();

  const canRegister = loadError === null && unavailableReason === null && originState?.ready === true;

  const handleAdded = (created: PasskeyRecord) => {
    setPasskeys(current => {
      const next = [...current, created];
      replacePasskeyCount(next.length);
      return next;
    });
  };

  const handleRenamed = (updated: PasskeyRecord) => {
    setPasskeys(current => current.map(item => item.id === updated.id ? updated : item));
  };

  const handleConfirmDelete = async () => {
    if (!deleting || busyDelete) return;
    setBusyDelete(true);
    setActionError(null);
    const result = await deleteOwnPasskey(deleting.id);
    setBusyDelete(false);
    if (result.error) {
      setActionError(result.error.message);
      setDeleting(null);
      return;
    }
    void syncPasskeySignal(result.data.signal);
    setPasskeys(current => {
      const next = current.filter(item => item.id !== deleting.id);
      replacePasskeyCount(next.length);
      return next;
    });
    toasts.succeed(t('settings.account.passkeys.deleteDialog.success'));
    setDeleting(null);
  };

  const renderRowActions = (passkey: PasskeyRecord) => (
    <div className="flex items-center gap-1">
      <TooltipIconButton
        disabled={busyDelete}
        icon={<EditRegular />}
        label={t('settings.account.passkeys.renameNamed', { name: passkey.name })}
        onClick={() => setRenaming(passkey)}
      />
      <TooltipIconButton
        danger
        disabled={busyDelete}
        icon={<DeleteRegular />}
        label={t('settings.account.passkeys.deleteNamed', { name: passkey.name })}
        onClick={() => setDeleting(passkey)}
      />
    </div>
  );

  const sharedDialogs = (
    <>
      <AddPasskeyDialog onAdded={handleAdded} onOpenChange={setAddOpen} open={addOpen} />
      <RenamePasskeyDialog onClose={() => setRenaming(null)} onRenamed={handleRenamed} passkey={renaming} />
      <ConfirmDialog
        actionIntent="danger"
        actionLabel={t('settings.account.passkeys.deleteDialog.confirm')}
        busy={busyDelete}
        message={deleting ? t('settings.account.passkeys.deleteDialog.message', { name: deleting.name }) : ''}
        onConfirm={() => void handleConfirmDelete()}
        onOpenChange={open => { if (!open && !busyDelete) setDeleting(null); }}
        open={deleting !== null}
        title={t('settings.account.passkeys.deleteDialog.title')}
      />
    </>
  );

  if (variant === 'expander') {
    return (
      <>
        <SettingsExpander
          action={
            <div className="flex items-center gap-3">
              <Text className={passkeys.length > 0 ? 'text-fui-fg2' : 'text-fui-fg3'} size={300}>
                {formatCountLabel(passkeys.length, t)}
              </Text>
              <Button
                disabled={!canRegister}
                icon={<Add20Regular />}
                onClick={event => {
                  event.stopPropagation();
                  setAddOpen(true);
                }}
              >
                {t('settings.account.passkeys.add')}
              </Button>
            </div>
          }
          contentFlush
          defaultOpen={passkeys.length > 0}
          description={t('settings.account.passkeys.description')}
          header={t('settings.account.passkeys.title')}
          icon={<PersonPasskey24Regular />}
        >
          {loadError && (
            <div className="px-4 py-3">
              <OutcomeMessageBar>{loadError}</OutcomeMessageBar>
            </div>
          )}
          {actionError && (
            <div className="px-4 py-3">
              <OutcomeMessageBar onDismiss={() => setActionError(null)}>{actionError}</OutcomeMessageBar>
            </div>
          )}
          {unavailableReason && (
            <div className="px-4 py-3">
              <OutcomeMessageBar intent="warning">{unavailableReason}</OutcomeMessageBar>
            </div>
          )}
          {passkeys.length === 0 ? (
            <SettingsExpanderItem
              description={t('settings.account.passkeys.empty')}
              header={t('settings.account.passkeys.notSet')}
            />
          ) : (
            passkeys.map(passkey => (
              <SettingsExpanderItem
                action={renderRowActions(passkey)}
                description={<PasskeyMetadata passkey={passkey} />}
                header={passkey.name}
                key={passkey.id}
              />
            ))
          )}
        </SettingsExpander>
        {sharedDialogs}
      </>
    );
  }

  if (variant === 'dialog') {
    return (
      <>
        <SettingsCard
          action={
            <Text className={passkeys.length > 0 ? 'text-fui-fg2' : 'text-fui-fg3'} size={300}>
              {formatCountLabel(passkeys.length, t)}
            </Text>
          }
          description={t('settings.account.passkeys.description')}
          header={t('settings.account.passkeys.title')}
          icon={<PersonPasskey24Regular />}
          onClick={() => setManageOpen(true)}
        />

        <DialogShell
          actions={
            <DialogActions>
              <Button onClick={() => setManageOpen(false)}>{t('ui.cancel')}</Button>
              <Button
                appearance="primary"
                disabled={!canRegister}
                icon={<Add20Regular />}
                onClick={() => setAddOpen(true)}
              >
                {t('settings.account.passkeys.add')}
              </Button>
            </DialogActions>
          }
          onOpenChange={(_, data) => setManageOpen(data.open)}
          open={manageOpen}
          surfaceClassName="!w-[min(560px,calc(100vw-48px))]"
          title={<DialogTitle>{t('settings.account.passkeys.title')}</DialogTitle>}
        >
          <Text className="text-fui-fg2" size={300}>{t('settings.account.passkeys.description')}</Text>
          {loadError && <OutcomeMessageBar>{loadError}</OutcomeMessageBar>}
          {actionError && <OutcomeMessageBar onDismiss={() => setActionError(null)}>{actionError}</OutcomeMessageBar>}
          {unavailableReason && <OutcomeMessageBar intent="warning">{unavailableReason}</OutcomeMessageBar>}

          {passkeys.length === 0 ? (
            <div className="rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider px-4 py-5 text-center">
              <Text className="text-fui-fg2" size={300}>{t('settings.account.passkeys.empty')}</Text>
            </div>
          ) : (
            <div className="grid gap-1">
              {passkeys.map(passkey => (
                <SettingsCard
                  action={renderRowActions(passkey)}
                  description={<PasskeyMetadata passkey={passkey} />}
                  header={passkey.name}
                  icon={<Key24Regular />}
                  key={passkey.id}
                />
              ))}
            </div>
          )}
        </DialogShell>
        {sharedDialogs}
      </>
    );
  }

  // Variant C: Dedicated section with one SettingsCard per passkey.
  return (
    <>
      <div className={`${SETTINGS_SECTION_HEADER_CLASS} flex items-center justify-between gap-3`}>
        <SectionHeader level={4} title={t('settings.account.passkeys.sectionTitle')} />
        <Button
          disabled={!canRegister}
          icon={<Add20Regular />}
          onClick={() => setAddOpen(true)}
        >
          {t('settings.account.passkeys.add')}
        </Button>
      </div>
      <div className="grid gap-1">
        {loadError && <OutcomeMessageBar>{loadError}</OutcomeMessageBar>}
        {actionError && <OutcomeMessageBar onDismiss={() => setActionError(null)}>{actionError}</OutcomeMessageBar>}
        {unavailableReason && <OutcomeMessageBar intent="warning">{unavailableReason}</OutcomeMessageBar>}
        {passkeys.length === 0 ? (
          <SettingsCard
            action={
              <Button disabled={!canRegister} icon={<Add20Regular />} onClick={() => setAddOpen(true)}>
                {t('settings.account.passkeys.add')}
              </Button>
            }
            description={t('settings.account.passkeys.empty')}
            header={t('settings.account.passkeys.notSet')}
            icon={<PersonPasskey24Regular />}
          />
        ) : (
          passkeys.map(passkey => (
            <SettingsCard
              action={renderRowActions(passkey)}
              description={<PasskeyMetadata passkey={passkey} />}
              header={passkey.name}
              icon={<PersonPasskey24Regular />}
              key={passkey.id}
            />
          ))
        )}
      </div>
      {sharedDialogs}
    </>
  );
}
