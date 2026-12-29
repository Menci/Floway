import {
  DeleteRegular,
  EditRegular,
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
import { useBootstrapStore } from '../../stores/bootstrap-store';
import {
  PasskeysPreviewBar,
  usePasskeysPreviewOptions,
  type PasskeysMetadataColorVariant,
} from './passkeys-preview-bar';
import { PASSKEY_NAME_MAX_LENGTH } from '@floway-dev/gateway-contracts';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, shortDate } from '@floway-dev/web-lib';
import {
  ConfirmDialog,
  DialogShell,
  Input,
  OutcomeMessageBar,
  SettingsExpander,
  SettingsExpanderItem,
  TooltipIconButton,
  useDialogInvocation,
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

function PasskeyMetadata({
  colorVariant,
  passkey,
}: {
  colorVariant: PasskeysMetadataColorVariant;
  passkey: PasskeyRecord;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const subtleClass = colorVariant === 'unified-fg2' ? 'text-fui-fg2' : 'text-fui-fg3';
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1 text-fui-fg2">
      <Tooltip content={dateTime(passkey.createdAt, locale)} relationship="description">
        <time className="winui-focus-rect text-fui-base200 text-fui-fg2" dateTime={passkey.createdAt} tabIndex={0}>
          {t('settings.account.passkeys.createdAt', { date: shortDate(passkey.createdAt, locale) })}
        </time>
      </Tooltip>
      <Text aria-hidden className={subtleClass} size={200}>/</Text>
      {passkey.lastUsedAt !== null ? (
        <Tooltip content={dateTime(passkey.lastUsedAt, locale)} relationship="description">
          <time className="winui-focus-rect text-fui-base200 text-fui-fg2" dateTime={passkey.lastUsedAt} tabIndex={0}>
            {t('settings.account.passkeys.lastUsedAt', { date: shortDate(passkey.lastUsedAt, locale) })}
          </time>
        </Tooltip>
      ) : (
        <Text className={subtleClass} size={200}>
          {t('settings.account.passkeys.neverUsed')}
        </Text>
      )}
    </span>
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
    formState: { errors },
  } = useForm<PasskeyNameForm>({
    resolver: zodResolver(addPasskeySchema),
    defaultValues: { name: '' },
  });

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
      title={<DialogTitle>{t('settings.account.passkeys.addDialog.title')}</DialogTitle>}
      width="compact"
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
  open,
  passkey,
  onClose,
  onRenamed,
}: {
  open: boolean;
  passkey: PasskeyRecord;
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
    formState: { errors },
  } = useForm<PasskeyNameForm>({
    resolver: zodResolver(renamePasskeySchema),
    defaultValues: { name: passkey.name },
  });

  const submit = async (values: PasskeyNameForm) => {
    if (saving) return;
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
      open={open}
      title={<DialogTitle>{t('settings.account.passkeys.renameDialog.title')}</DialogTitle>}
      width="compact"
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

export function AccountPasskeysCard({
  initialData,
  isAdmin,
  loadError,
}: {
  initialData: PasskeyListResponse | null;
  isAdmin: boolean;
  loadError: string | null;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const toasts = useOutcomeToasts();
  const replacePasskeyCount = useAuthStore(state => state.replacePasskeyCount);
  const bootstrapRuntime = useBootstrapStore(state => state.runtime);
  const bootstrapPasskey = useBootstrapStore(state => state.passkey);
  const preview = usePasskeysPreviewOptions();

  const [prevInitialData, setPrevInitialData] = useState(initialData);
  const [passkeys, setPasskeys] = useState<PasskeyRecord[]>(() => initialData?.passkeys ?? []);
  if (prevInitialData !== initialData) {
    setPrevInitialData(initialData);
    setPasskeys(initialData?.passkeys ?? []);
  }
  const addDialog = useDialogInvocation<void>();
  const renameDialog = useDialogInvocation<PasskeyRecord>();
  const deleteDialog = useDialogInvocation<PasskeyRecord>();
  const [revealAfterAdd, setRevealAfterAdd] = useState(false);
  const [busyDelete, setBusyDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (initialData?.signal) {
      void syncPasskeySignal(initialData.signal);
    }
  }, [initialData]);

  const originState = initialData?.originState ?? null;
  const sitePasskeysUnconfigured = originState !== null
    ? !originState.ready
    : bootstrapRuntime !== null && bootstrapPasskey === null;
  if (!isAdmin && sitePasskeysUnconfigured) {
    return null;
  }

  const browserSupported = isPasskeySupportedInBrowser();
  const originMismatch = originState?.ready === true
    && typeof window !== 'undefined'
    && window.location.origin !== originState.origin;

  const liveUnavailableReason: string | null = (() => {
    if (originState === null) return null;
    if (!originState.ready) {
      return originState.reason === 'ip-address'
        ? t('settings.account.passkeys.unavailable.ipOrigin')
        : t('settings.account.passkeys.unavailable.missingOrigin');
    }
    if (originMismatch) {
      return t('settings.account.passkeys.unavailable.originMismatch', { origin: originState.origin });
    }
    if (!browserSupported) return t('settings.account.passkeys.unavailable.unsupportedBrowser');
    return null;
  })();

  const previewPasskeys: PasskeyRecord[] = preview.options.mode === 'ready' && passkeys.length === 0
    ? [
        {
          id: 'preview-1',
          name: 'YubiKey 5C NFC',
          deviceType: 'singleDevice',
          backedUp: false,
          transports: ['usb', 'nfc'],
          aaguid: '00000000-0000-0000-0000-000000000000',
          createdAt: '2026-12-16T08:00:00.000Z',
          lastUsedAt: null,
        },
        {
          id: 'preview-2',
          name: 'MacBook Pro Touch ID',
          deviceType: 'multiDevice',
          backedUp: true,
          transports: ['internal'],
          aaguid: '00000000-0000-0000-0000-000000000000',
          createdAt: '2026-12-25T10:30:00.000Z',
          lastUsedAt: '2026-12-29T18:15:00.000Z',
        },
      ]
    : passkeys;

  const unavailableReason: string | null = preview.options.mode === 'ready'
    ? null
    : preview.options.mode === 'unconfigured'
      ? t('settings.account.passkeys.unavailable.missingOrigin')
      : liveUnavailableReason;

  const hasPasskeys = previewPasskeys.length > 0;
  const isUnavailable = unavailableReason !== null;
  const canRegister = preview.options.mode === 'ready'
    ? true
    : loadError === null && !isUnavailable && originState?.ready === true;
  const showPasskeyRows = !isUnavailable || preview.options.unavailableList === 'keep-list';
  const isZh = locale.startsWith('zh');
  const shortAddLabel = isZh ? '添加' : 'Add';
  const optionAHeader = isZh ? '添加新通行密钥' : t('settings.account.passkeys.addRowTitle');

  const handleAdded = (created: PasskeyRecord) => {
    const next = [...passkeys, created];
    setPasskeys(next);
    replacePasskeyCount(next.length);
    setRevealAfterAdd(true);
  };

  const handleRenamed = (updated: PasskeyRecord) => {
    setPasskeys(current => current.map(item => item.id === updated.id ? updated : item));
  };

  const handleConfirmDelete = async () => {
    const target = deleteDialog.invocation?.value;
    if (!target || busyDelete) return;
    setBusyDelete(true);
    setDeleteError(null);
    const result = await deleteOwnPasskey(target.id);
    setBusyDelete(false);
    if (result.error) {
      setDeleteError(result.error.message);
      return;
    }
    void syncPasskeySignal(result.data.signal);
    const next = passkeys.filter(item => item.id !== target.id);
    setPasskeys(next);
    replacePasskeyCount(next.length);
    if (next.length === 0) setRevealAfterAdd(false);
    toasts.succeed(t('settings.account.passkeys.deleteDialog.success'));
    deleteDialog.close();
  };

  return (
    <>
      <SettingsExpander
        action={isUnavailable ? (
          <Text className="text-fui-fg2" size={300}>
            {t('settings.account.passkeys.unavailable.label')}
          </Text>
        ) : hasPasskeys ? (
          <Text className="text-fui-fg2" size={300}>
            {t('settings.account.passkeys.count', { count: previewPasskeys.length })}
          </Text>
        ) : (
          <Button
            disabled={!canRegister}
            onClick={() => addDialog.open()}
          >
            {t('settings.account.passkeys.add')}
          </Button>
        )}
        contentFlush
        description={t('settings.account.passkeys.description')}
        expandable={hasPasskeys || isUnavailable}
        header={t('settings.account.passkeys.title')}
        icon={<PersonPasskey24Regular />}
        revealOn={revealAfterAdd || preview.revealCounter > 0}
      >
        {unavailableReason !== null && (
          <div className="px-4 py-3">
            <OutcomeMessageBar intent="warning">{unavailableReason}</OutcomeMessageBar>
          </div>
        )}
        {showPasskeyRows && previewPasskeys.map(passkey => (
          <SettingsExpanderItem
            action={
              <div className="flex items-center gap-1">
                <TooltipIconButton
                  disabled={busyDelete}
                  icon={<EditRegular />}
                  label={t('settings.account.passkeys.renameNamed', { name: passkey.name })}
                  onClick={() => renameDialog.open(passkey)}
                />
                <TooltipIconButton
                  danger
                  disabled={busyDelete}
                  icon={<DeleteRegular />}
                  label={t('settings.account.passkeys.deleteNamed', { name: passkey.name })}
                  onClick={() => {
                    setDeleteError(null);
                    deleteDialog.open(passkey);
                  }}
                />
              </div>
            }
            description={<PasskeyMetadata colorVariant={preview.options.metadataColor} passkey={passkey} />}
            header={passkey.name}
            key={passkey.id}
          />
        ))}
        {!isUnavailable && (
          preview.options.addRow === 'B' ? (
            <SettingsExpanderItem
              action={
                <Button
                  disabled={!canRegister}
                  onClick={() => addDialog.open()}
                >
                  {t('settings.account.passkeys.add')}
                </Button>
              }
              contentAlignment="left"
            />
          ) : (
            <SettingsExpanderItem
              action={
                <Button
                  disabled={!canRegister}
                  onClick={() => addDialog.open()}
                >
                  {preview.options.addRow === 'A' ? shortAddLabel : t('settings.account.passkeys.add')}
                </Button>
              }
              header={preview.options.addRow === 'A' ? optionAHeader : t('settings.account.passkeys.addRowTitle')}
            />
          )
        )}
      </SettingsExpander>

      {import.meta.env.DEV && (
        <PasskeysPreviewBar
          isLiveUnavailable={liveUnavailableReason !== null}
          onUpdate={preview.update}
          options={preview.options}
        />
      )}

      {!hasPasskeys && loadError && <OutcomeMessageBar>{loadError}</OutcomeMessageBar>}

      {addDialog.invocation && (
        <AddPasskeyDialog
          key={addDialog.invocation.key}
          onAdded={handleAdded}
          onOpenChange={open => { if (!open) addDialog.close(); }}
          open={addDialog.isOpen}
        />
      )}
      {renameDialog.invocation && (
        <RenamePasskeyDialog
          key={renameDialog.invocation.key}
          onClose={renameDialog.close}
          onRenamed={handleRenamed}
          open={renameDialog.isOpen}
          passkey={renameDialog.invocation.value}
        />
      )}
      {deleteDialog.invocation && (
        <ConfirmDialog
          actionIntent="danger"
          actionLabel={t('settings.account.passkeys.deleteDialog.confirm')}
          busy={busyDelete}
          error={deleteError}
          key={deleteDialog.invocation.key}
          message={t('settings.account.passkeys.deleteDialog.message', { name: deleteDialog.invocation.value.name })}
          onConfirm={() => void handleConfirmDelete()}
          onDismissError={() => setDeleteError(null)}
          onOpenChange={open => {
            if (!open && !busyDelete) {
              deleteDialog.close();
              setDeleteError(null);
            }
          }}
          open={deleteDialog.isOpen}
          title={t('settings.account.passkeys.deleteDialog.title')}
        />
      )}
    </>
  );
}
