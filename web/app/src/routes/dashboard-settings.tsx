import { CloudLink24Regular, DataUsage24Regular, Edit24Regular, LockClosed24Regular, Mail24Regular } from '@fluentui/react-icons';
import { zodResolver } from '@hookform/resolvers/zod';
import { useEffect, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { useFetcher } from 'react-router';
import { z } from 'zod';

import { changeOwnPassword, updateOwnEmail, updateOwnPreferences, type AuthUser } from '../api/auth';
import { api, callApi } from '../api/client';
import { getClientSettings, putOwnClientSettings, type ClientSettingsSnapshot } from '../api/client-settings';
import { listOwnPasskeys, type PasskeyListResponse } from '../api/passkeys';
import { codexPreviewFromModelsResult, type CodexModelsPreview } from '../components/client-settings/codex-auto-approval-card';
import { ClientSettingsSection } from '../components/client-settings/section';
import { ClientSettingsSectionHeader } from '../components/client-settings/section-header';
import { AccountPasskeysSlot } from '../components/settings/passkeys-section';
import { UserAvatar } from '../components/users/avatar';
import { setLanguage } from '../i18n';
import { useTranslation } from '../i18n/translation';
import { useAuthStore } from '../stores/auth-store';
import { useUserPreferences } from '../stores/use-preferences';
import type { Route } from './+types/dashboard-settings';
import { useDashboardOutletContext } from './dashboard-context';
import { requireDashboardSession } from './guards';
import { resolveClientSettings, type UserPreferences } from '@floway-dev/gateway-contracts';
import { QUOTA_DISPLAYS, type QuotaDisplay } from '@floway-dev/upstream-shared';
import { browserLanguage, languageNames, normalizeLanguage, supportedLanguages } from '@floway-dev/web-i18n';
import { PageHeader, DialogShell, Dropdown, Input, SETTINGS_COLUMN_MAX_WIDTH_CLASS, SETTINGS_PAGE_CLASS, SETTINGS_SECTION_HEADER_CLASS, LocalLanguageZiIcon, OutcomeMessageBar, useOutcomeToasts, SectionHeader, SettingsCard, SettingsSwitch } from '@floway-dev/web-ui';
import { getAltKeyLabel, syncUiTextEditorPreference } from '@floway-dev/web-ui-text-editor';
import {
  Button,
  DialogActions,
  DialogTitle,
  Field,
  Option,
  Text,
  makeStyles,
  mergeClasses,
} from '@floway-dev/web-winui';

interface LoaderData {
  clientSettings: ClientSettingsSnapshot | null;
  clientSettingsError: string | null;
  passkeys: PasskeyListResponse | null;
  passkeysError: string | null;
  codexPreview?: CodexModelsPreview | undefined;
}

const useStyles = makeStyles({
  // Windows 11 25H2 (Build 26200) Templates2.xbf EntityItemLargeUserTileTemplate:
  // UserNameTextBlock uses CaptionTextBlockStyle (Normal weight) with explicit
  // FontSize 18, LineHeight 24, PrimaryTextBrush, single-line ellipsis, and
  // UppercaseConverter. Fluent's Text size ramp skips 18px (stepping 16 -> 20).
  heroName: {
    fontSize: '18px',
    fontWeight: 400,
    lineHeight: '24px',
    margin: 0,
    minWidth: 0,
    textTransform: 'uppercase',
  },
  // Read-only value text stays transparent to pointer hit-testing so hovering
  // or clicking over the value activates the clickable SettingsCard row itself.
  emailReadout: {
    maxWidth: 'min(280px, 100%)',
    pointerEvents: 'none',
  },
});

export async function clientLoader(): Promise<LoaderData> {
  requireDashboardSession();
  const [result, modelsResult, passkeysResult] = await Promise.all([
    getClientSettings(),
    callApi(() => api.api.models.$get({ query: {} })),
    listOwnPasskeys(),
  ]);
  return {
    clientSettings: result.error ? null : result.data,
    clientSettingsError: result.error ? result.error.message : null,
    passkeys: passkeysResult.error ? null : passkeysResult.data,
    passkeysError: passkeysResult.error ? passkeysResult.error.message : null,
    codexPreview: codexPreviewFromModelsResult(modelsResult),
  };
}

const passwordSchema = z
  .object({
    currentPassword: z
      .string()
      .min(1, 'settings.account.validation.currentPasswordRequired')
      .max(1024, 'common.validation.passwordMax'),
    newPassword: z
      .string()
      .min(1, 'settings.account.validation.newPasswordRequired')
      .max(1024, 'common.validation.passwordMax'),
    confirmPassword: z.string(),
  })
  .refine(values => values.newPassword === values.confirmPassword, {
    message: 'settings.account.validation.passwordMismatch',
    path: ['confirmPassword'],
  });

type PasswordFormValues = z.infer<typeof passwordSchema>;

type SettingsActionData =
  | { ok: true }
  | { ok: false; error: string };

const submittedField = (formData: FormData, name: string): string => {
  const value = formData.get(name);
  if (typeof value !== 'string') throw new TypeError(`Password form submitted without ${name}`);
  return value;
};

export async function clientAction({
  request,
}: Route.ClientActionArgs): Promise<SettingsActionData> {
  const formData = await request.formData();
  const result = await changeOwnPassword({
    currentPassword: submittedField(formData, 'currentPassword'),
    newPassword: submittedField(formData, 'newPassword'),
  });

  if (result.error) return { ok: false, error: result.error.message };
  return { ok: true };
}

export default function DashboardSettings({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const styles = useStyles();
  const [emailOpen, setEmailOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const user = useDashboardOutletContext().user;

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('settings.account.title')} />

      <div className={SETTINGS_PAGE_CLASS}>
        <AccountProfileHero user={user} />

        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.account.account')} /></div>
        <div className="grid gap-1">
          <SettingsCard
            action={
              <Text
                block
                className={mergeClasses(styles.emailReadout, user.email !== null ? 'text-fui-fg2' : 'text-fui-fg3')}
                truncate
                wrap={false}
              >
                {user.email ?? t('settings.account.email.notSet')}
              </Text>
            }
            description={t(user.hasExternalIdentity ? 'settings.account.email.descriptionSso' : 'settings.account.email.description')}
            header={t('settings.account.email.title')}
            icon={<Mail24Regular />}
            onClick={() => setEmailOpen(true)}
          />
          {user.hasExternalIdentity ? (
            <SettingsCard
              description={t('settings.account.singleSignOn.description')}
              header={t('settings.account.singleSignOn.title')}
              icon={<CloudLink24Regular />}
            />
          ) : (
            <>
              <SettingsCard
                description={t('settings.account.password.description')}
                header={t('settings.account.password.title')}
                icon={<LockClosed24Regular />}
                onClick={() => setPasswordOpen(true)}
              />
              <AccountPasskeysSlot
                initialData={loaderData.passkeys}
                loadError={loaderData.passkeysError}
                placement="account-cards"
              />
            </>
          )}
        </div>

        {!user.hasExternalIdentity && (
          <AccountPasskeysSlot
            initialData={loaderData.passkeys}
            loadError={loaderData.passkeysError}
            placement="standalone-section"
          />
        )}

        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.account.appearance')} /></div>
        <PreferencesSection />

        <ClientSettingsSectionHeader scope="user" />
        {loaderData.clientSettingsError
          ? <OutcomeMessageBar>{loaderData.clientSettingsError}</OutcomeMessageBar>
          : loaderData.clientSettings !== null && (
            <ClientSettingsSection
              codexPreview={loaderData.codexPreview}
              initialSettings={loaderData.clientSettings.user}
              onSave={async next => {
                const res = await putOwnClientSettings(next);
                return res.error ? res : { data: res.data.user };
              }}
              parent={resolveClientSettings({ global: loaderData.clientSettings.global })}
              scope="user"
            />
          )}

        <div className={SETTINGS_SECTION_HEADER_CLASS}><SectionHeader level={4} title={t('settings.account.developer')} /></div>
        <DeveloperSection />
      </div>

      <EmailDialog email={user.email} onOpenChange={setEmailOpen} open={emailOpen} />
      {!user.hasExternalIdentity && <PasswordDialog onOpenChange={setPasswordOpen} open={passwordOpen} />}
    </section>
  );
}

// Windows 11 25H2 (Build 26200) HeroUserControl.xbf (`VisualGrid` Margin 0,12,16,12)
// and Templates2.xbf (`EntityItemUserAccountImageTemplate` 92px disc +
// `EntityItemLargeUserTileTemplate` vertically centered 0-spacing stack).
// Floway omits the email line when unset and always renders the role line.
function AccountProfileHero({ user }: { user: AuthUser }) {
  const { t } = useTranslation();
  const styles = useStyles();
  const roleKey = user.isAdmin ? 'directory.users.role.admin' : 'directory.users.role.standard';

  return (
    <div className="flex items-center gap-4 py-3 min-w-0">
      <div className="flex-none">
        <UserAvatar email={user.email} size={92} username={user.username} />
      </div>
      <div className="grid min-w-0">
        <Text as="h2" className={styles.heroName} truncate wrap={false}>
          {user.username}
        </Text>
        {user.email !== null && (
          <Text block className="text-fui-fg2" size={300} truncate wrap={false}>
            {user.email}
          </Text>
        )}
        <Text block className="text-fui-fg2" size={300}>
          {t(roleKey)}
        </Text>
      </div>
    </div>
  );
}

const EMAIL_MAX_LENGTH = 254;
const emailFormat = z.email();

const normalizeEmail = (raw: string): string | null => {
  const trimmed = raw.trim().toLowerCase();
  return trimmed === '' ? null : trimmed;
};

const emailFormSchema = z.object({
  email: z.string().refine(value => {
    const trimmed = value.trim();
    return trimmed === '' || (trimmed.length <= EMAIL_MAX_LENGTH && emailFormat.safeParse(trimmed).success);
  }, 'settings.account.email.invalid'),
});

type EmailFormValues = z.infer<typeof emailFormSchema>;

function EmailDialog({
  email,
  onOpenChange,
  open,
}: {
  email: string | null;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const replaceEmail = useAuthStore(state => state.replaceEmail);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<EmailFormValues>({
    resolver: zodResolver(emailFormSchema),
    defaultValues: { email: email ?? '' },
  });

  useEffect(() => {
    reset({ email: email ?? '' });
  }, [email, reset]);

  const rawEmail = useWatch({ control, name: 'email' });
  const dirty = normalizeEmail(rawEmail) !== email;

  const close = () => {
    setSaveError(null);
    reset({ email: email ?? '' });
    onOpenChange(false);
  };

  const submit = async (values: EmailFormValues) => {
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    const result = await updateOwnEmail({ email: normalizeEmail(values.email) });
    setSaving(false);
    if (result.error) {
      setSaveError(result.error.message);
      return;
    }
    replaceEmail(result.data.email);
    reset({ email: result.data.email ?? '' });
    toasts.succeed(t('settings.account.email.updated'));
    onOpenChange(false);
  };

  return (
    <DialogShell
      actions={
        <DialogActions>
          <Button disabled={saving} onClick={close}>{t('ui.cancel')}</Button>
          <Button appearance="primary" disabled={!dirty} disabledFocusable={saving} type="submit">
            {t('settings.account.email.save')}
          </Button>
        </DialogActions>
      }
      onOpenChange={(_, data) => { if (!data.open && !saving) close(); }}
      onSubmit={() => void handleSubmit(submit)()}
      open={open}
      surfaceClassName="!w-[min(430px,calc(100vw-48px))]"
      title={<DialogTitle>{t('settings.account.email.editTitle')}</DialogTitle>}
    >
      <Controller
        control={control}
        name="email"
        render={({ field }) => (
          <Field
            hint={errors.email ? undefined : t('settings.account.email.removeHint')}
            label={t('settings.account.email.title')}
            validationMessage={errors.email?.message ? t(errors.email.message) : undefined}
            validationState={errors.email ? 'error' : 'none'}
          >
            <Input
              {...field}
              autoComplete="email"
              disabled={saving}
              placeholder={t('settings.account.email.placeholder')}
              spellCheck={false}
              type="email"
            />
          </Field>
        )}
      />

      {saveError && <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>}
    </DialogShell>
  );
}

// Lightweight appearance preferences persist immediately on selection, matching
// Windows 11 Settings guidelines and DeveloperSection below.
// https://github.com/MicrosoftDocs/windows-dev-docs/blob/9faccce8e799865138ad3d9833c2e553cefeebbc/hub/apps/design/app-settings/guidelines-for-app-settings.md
function PreferencesSection() {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const saved = useUserPreferences();
  const replacePreferences = useAuthStore(state => state.replacePreferences);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const persist = async (patch: Partial<Pick<UserPreferences, 'quotaDisplay' | 'language'>>) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const result = await updateOwnPreferences(patch);
    setSaving(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    const next = result.data.preferences;
    replacePreferences(next);
    if ('language' in patch) {
      if (next.language !== null) await setLanguage(next.language);
      else await setLanguage(browserLanguage());
    }
    toasts.succeed(t('settings.account.preferences.saved'));
  };

  const quotaLabels: Record<QuotaDisplay, string> = {
    remaining: t('settings.account.preferences.quotaDisplay.remaining'),
    used: t('settings.account.preferences.quotaDisplay.used'),
  };
  const languageLabel = saved.language === null ? t('settings.account.preferences.language.browser') : languageNames[saved.language];

  return <>
    <div className="grid gap-1">
      <SettingsCard
        action={<Dropdown
          aria-label={t('settings.account.preferences.quotaDisplay.title')}
          disabled={saving}
          onOptionSelect={(_, data) => {
            // `Dropdown` still opens its list for an option it reports as
            // undefined, so the guard is what keeps an unknown selection from
            // reaching the request as `null`.
            if (data.optionValue === undefined) return;
            const nextQuota = data.optionValue as QuotaDisplay;
            if (nextQuota === saved.quotaDisplay) return;
            void persist({ quotaDisplay: nextQuota });
          }}
          selectedOptions={[saved.quotaDisplay]}
          value={quotaLabels[saved.quotaDisplay]}
        >
          {QUOTA_DISPLAYS.map(value => <Option key={value} text={quotaLabels[value]} value={value}>{quotaLabels[value]}</Option>)}
        </Dropdown>}
        description={t('settings.account.preferences.quotaDisplay.description')}
        header={t('settings.account.preferences.quotaDisplay.title')}
        icon={<DataUsage24Regular />}
      />

      <SettingsCard
        action={<Dropdown
          aria-label={t('common.language')}
          disabled={saving}
          onOptionSelect={(_, data) => {
            if (data.optionValue === undefined) return;
            const nextLanguage = data.optionValue === 'browser' ? null : normalizeLanguage(data.optionValue);
            if (nextLanguage === saved.language) return;
            void persist({ language: nextLanguage });
          }}
          selectedOptions={[saved.language ?? 'browser']}
          value={languageLabel}
        >
          <Option text={t('settings.account.preferences.language.browser')} value="browser">{t('settings.account.preferences.language.browser')}</Option>
          {supportedLanguages.map(language => <Option key={language} text={languageNames[language]} value={language}>{languageNames[language]}</Option>)}
        </Dropdown>}
        header={t('common.language')}
        icon={<LocalLanguageZiIcon />}
      />
    </div>

    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </>;
}

function DeveloperSection() {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const saved = useUserPreferences();
  const replacePreferences = useAuthStore(state => state.replacePreferences);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleUiTextEditor = async (enabled: boolean) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const result = await updateOwnPreferences({ uiTextEditor: enabled });
    setSaving(false);
    if (result.error) {
      setError(result.error.message);
      return;
    }
    const next = result.data.preferences;
    replacePreferences(next);
    if (syncUiTextEditorPreference(next.uiTextEditor)) return;
    toasts.succeed(t('settings.account.preferences.saved'));
  };

  return <>
    <SettingsCard
      action={<SettingsSwitch
        checked={saved.uiTextEditor}
        disabled={saving}
        label={t('settings.account.preferences.uiTextEditor.title')}
        onChange={checked => void toggleUiTextEditor(checked)}
      />}
      description={t('settings.account.preferences.uiTextEditor.description', { key: getAltKeyLabel() })}
      header={t('settings.account.preferences.uiTextEditor.title')}
      icon={<Edit24Regular />}
    />
    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </>;
}

function PasswordDialog({ onOpenChange, open }: { onOpenChange: (open: boolean) => void; open: boolean }) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const fetcher = useFetcher<SettingsActionData>();
  const [dismissed, setDismissed] = useState<SettingsActionData | null>(null);
  const saving = fetcher.state !== 'idle';
  const {
    control,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<PasswordFormValues>({
    resolver: zodResolver(passwordSchema),
    defaultValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
    },
  });

  // A dismissal names the result it dismissed rather than clearing a copy, so the
  // next submission's failure appears on its own account. The gateway's message
  // is prose, not a message key: `t` would read its first colon as a namespace
  // separator and hand back the tail.
  const error = fetcher.data && !fetcher.data.ok && fetcher.data !== dismissed
    ? fetcher.data.error
    : null;

  useEffect(() => {
    if (!fetcher.data?.ok) return;
    reset();
    toasts.succeed(t('settings.account.passwordUpdated'));
    onOpenChange(false);
  }, [fetcher.data, onOpenChange, reset, t, toasts]);

  const submit = (values: PasswordFormValues) => {
    // `disabledFocusable` leaves the native disabled attribute off, so a second
    // Enter still submits; refusing here is what makes the button inert.
    if (saving) return;
    void fetcher.submit(values, { method: 'post' });
  };

  return <DialogShell
    actions={<DialogActions>
      <Button disabled={saving} onClick={() => onOpenChange(false)}>{t('ui.cancel')}</Button>
      <Button appearance="primary" disabledFocusable={saving} type="submit">{t('settings.account.password.submit')}</Button>
    </DialogActions>}
    onOpenChange={(_, data) => { if (!data.open && !saving) onOpenChange(false); }}
    onSubmit={() => void handleSubmit(submit)()}
    open={open}
    surfaceClassName="!w-[min(430px,calc(100vw-48px))]"
    title={<DialogTitle>{t('settings.account.password.title')}</DialogTitle>}
  >
    <Controller
      control={control}
      name="currentPassword"
      render={({ field }) => (
        <Field
          label={t('settings.account.currentPassword')}
          validationMessage={errors.currentPassword?.message ? t(errors.currentPassword.message) : undefined}
          validationState={errors.currentPassword ? 'error' : 'none'}
        >
          <Input {...field} autoComplete="current-password" disabled={saving} type="password" />
        </Field>
      )}
    />

    <Controller
      control={control}
      name="newPassword"
      render={({ field }) => (
        <Field
          label={t('settings.account.newPassword')}
          validationMessage={errors.newPassword?.message ? t(errors.newPassword.message) : undefined}
          validationState={errors.newPassword ? 'error' : 'none'}
        >
          <Input {...field} autoComplete="new-password" disabled={saving} type="password" />
        </Field>
      )}
    />

    <Controller
      control={control}
      name="confirmPassword"
      render={({ field }) => (
        <Field
          label={t('settings.account.confirmPassword')}
          validationMessage={errors.confirmPassword?.message ? t(errors.confirmPassword.message) : undefined}
          validationState={errors.confirmPassword ? 'error' : 'none'}
        >
          <Input {...field} autoComplete="new-password" disabled={saving} type="password" />
        </Field>
      )}
    />

    <Text size={200} className="text-fui-fg2">{t('settings.account.otherDevices')}</Text>

    {error && <OutcomeMessageBar onDismiss={() => setDismissed(fetcher.data ?? null)}>{error}</OutcomeMessageBar>}
  </DialogShell>;
}
