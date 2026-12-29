import { EyeOffRegular, EyeRegular, ShieldGlobe24Regular } from '@fluentui/react-icons';
import { useState, type FormEvent } from 'react';

import { putSingleSignOn, testSingleSignOn, type SingleSignOnSettings } from '../../api/single-sign-on';
import { Trans, useTranslation } from '../../i18n/translation';
import { useSiteSettingsStore } from '../../stores/site-settings-store';
import { GroupsCombobox } from '../groups/field';
import type { DirectoryGroupOption } from '../users/directory';
import {
  CONTROL_ROW_CLASS,
  copyOutcomeIcon,
  Input,
  OutcomeMessageBar,
  RouteLink,
  SecretInput,
  SettingsExpander,
  SettingsExpanderItem,
  SettingsSwitch,
  TooltipIconButton,
  TruncationTooltip,
  useCopyLabel,
  useCopyToClipboard,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, Field, Spinner, Text } from '@floway-dev/web-winui';

const PROVIDER_NAME_MAX_LENGTH = 64;
const SESSION_MAX_HOURS = 365 * 24;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const CONTROL_SLOT_CLASS = 'w-[360px] max-w-full';

type ValidatedField =
  | 'publicOrigin'
  | 'providerName'
  | 'issuer'
  | 'clientId'
  | 'clientSecret'
  | 'scopes'
  | 'defaultGroupIds'
  | 'sessionTtlHours';

type FieldValidation =
  | { key: 'settings.singleSignOn.validation.required' }
  | { key: 'settings.singleSignOn.validation.providerNameMax'; params: { max: number } }
  | { key: 'settings.singleSignOn.validation.urlInvalid' }
  | { key: 'settings.singleSignOn.validation.urlHttpsRequired' }
  | { key: 'settings.singleSignOn.validation.originNoPath'; params: { origin: string } }
  | { key: 'settings.singleSignOn.validation.scopesOpenid' }
  | { key: 'settings.singleSignOn.validation.unavailableGroups' }
  | { key: 'settings.singleSignOn.validation.sessionHours'; params: { max: number } };

type ValidationErrors = Partial<Record<ValidatedField, FieldValidation>>;

const isAllowedSignInUrl = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTS.includes(hostname));
};

const validateUrl = (raw: string): FieldValidation | null => {
  const value = raw.trim();
  if (!URL.canParse(value)) return { key: 'settings.singleSignOn.validation.urlInvalid' };
  const { protocol, hostname } = new URL(value);
  if (protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTS.includes(hostname))) return null;
  return { key: 'settings.singleSignOn.validation.urlHttpsRequired' };
};

const parseValidOrigin = (raw: string): string | null => {
  const normalized = raw.trim().replace(/\/$/, '');
  if (!normalized || !isAllowedSignInUrl(normalized)) return null;
  const { origin } = new URL(normalized);
  return normalized === origin ? origin : null;
};

const parseSessionHours = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const hours = Number(trimmed);
  return Number.isInteger(hours) && hours >= 1 && hours <= SESSION_MAX_HOURS ? hours : null;
};

const initialDraftFor = (settings: SingleSignOnSettings): SingleSignOnSettings => ({
  ...settings,
  defaultGroupIds: [...settings.defaultGroupIds],
  publicOrigin: settings.publicOrigin
    || (isAllowedSignInUrl(window.location.origin) ? window.location.origin : ''),
});

const validateDraft = (
  draft: SingleSignOnSettings,
  sessionTtlInput: string,
  groups: readonly DirectoryGroupOption[],
): ValidationErrors => {
  const errors: ValidationErrors = {};
  if (draft.providerName.trim().length > PROVIDER_NAME_MAX_LENGTH) {
    errors.providerName = { key: 'settings.singleSignOn.validation.providerNameMax', params: { max: PROVIDER_NAME_MAX_LENGTH } };
  }
  if (parseSessionHours(sessionTtlInput) === null) {
    errors.sessionTtlHours = { key: 'settings.singleSignOn.validation.sessionHours', params: { max: SESSION_MAX_HOURS } };
  }
  if (!draft.enabled) return errors;

  const publicOrigin = draft.publicOrigin.trim().replace(/\/$/, '');
  if (publicOrigin === '') {
    errors.publicOrigin = { key: 'settings.singleSignOn.validation.required' };
  } else {
    const urlError = validateUrl(publicOrigin);
    if (urlError) {
      errors.publicOrigin = urlError;
    } else {
      const { origin } = new URL(publicOrigin);
      if (publicOrigin !== origin) {
        errors.publicOrigin = { key: 'settings.singleSignOn.validation.originNoPath', params: { origin } };
      }
    }
  }

  if (draft.providerName.trim() === '') errors.providerName = { key: 'settings.singleSignOn.validation.required' };

  if (draft.issuer.trim() === '') {
    errors.issuer = { key: 'settings.singleSignOn.validation.required' };
  } else {
    const urlError = validateUrl(draft.issuer);
    if (urlError) errors.issuer = urlError;
  }

  if (draft.clientId.trim() === '') errors.clientId = { key: 'settings.singleSignOn.validation.required' };
  if (draft.clientSecret.trim() === '') errors.clientSecret = { key: 'settings.singleSignOn.validation.required' };

  if (!draft.scopes.trim().split(/\s+/).includes('openid')) {
    errors.scopes = { key: 'settings.singleSignOn.validation.scopesOpenid' };
  }

  const activeGroupIds = new Set(groups.map(group => group.id));
  if (draft.defaultGroupIds.some(id => !activeGroupIds.has(id))) {
    errors.defaultGroupIds = { key: 'settings.singleSignOn.validation.unavailableGroups' };
  }

  return errors;
};

type DiscoveryTestResult = { ok: true } | { ok: false; error: string };

export function SingleSignOnSection({ groups, initialSettings }: {
  groups: readonly DirectoryGroupOption[];
  initialSettings: SingleSignOnSettings;
}) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const refreshSiteSettings = useSiteSettingsStore(state => state.refresh);

  const [prevInitial, setPrevInitial] = useState(initialSettings);
  const [draft, setDraft] = useState<SingleSignOnSettings>(() => initialDraftFor(initialSettings));
  const [sessionTtlInput, setSessionTtlInput] = useState(() => String(initialSettings.sessionTtlHours));
  const [submitted, setSubmitted] = useState(false);
  const [secretVisible, setSecretVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<DiscoveryTestResult | null>(null);
  const [issuerTestError, setIssuerTestError] = useState<FieldValidation | null>(null);

  if (initialSettings !== prevInitial) {
    setPrevInitial(initialSettings);
    setDraft(initialDraftFor(initialSettings));
    setSessionTtlInput(String(initialSettings.sessionTtlHours));
    setSubmitted(false);
    setSaveError(null);
    setTestResult(null);
    setIssuerTestError(null);
  }

  const busy = saving || testing;
  const patch = (changes: Partial<SingleSignOnSettings>) => {
    setDraft(current => ({ ...current, ...changes }));
    if ('issuer' in changes) {
      setTestResult(null);
      setIssuerTestError(null);
    }
  };

  const validOrigin = parseValidOrigin(draft.publicOrigin);
  const redirectUri = validOrigin === null ? null : `${validOrigin}/login/callback`;
  const validationErrors = submitted ? validateDraft(draft, sessionTtlInput, groups) : {};
  const effectiveIssuerError = validationErrors.issuer ?? issuerTestError;
  const hasVisibleErrors = Object.keys(validationErrors).length > 0 || issuerTestError !== null;

  const formatValidation = (error: FieldValidation | undefined | null): string | undefined => {
    if (!error) return undefined;
    switch (error.key) {
    case 'settings.singleSignOn.validation.providerNameMax':
      return t('settings.singleSignOn.validation.providerNameMax', error.params);
    case 'settings.singleSignOn.validation.originNoPath':
      return t('settings.singleSignOn.validation.originNoPath', error.params);
    case 'settings.singleSignOn.validation.sessionHours':
      return t('settings.singleSignOn.validation.sessionHours', error.params);
    default:
      return t(error.key);
    }
  };

  const save = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    // disabledFocusable leaves the submit button interactive while busy, so this guard makes repeat presses inert.
    if (busy) return;
    setSubmitted(true);
    setIssuerTestError(null);
    const errors = validateDraft(draft, sessionTtlInput, groups);
    if (Object.keys(errors).length > 0) return;

    const sessionTtlHours = parseSessionHours(sessionTtlInput)!;
    const payload: SingleSignOnSettings = { ...draft, sessionTtlHours };
    setSaving(true);
    setSaveError(null);
    const result = await putSingleSignOn(payload);
    setSaving(false);
    if (result.error) {
      setSaveError(result.error.message);
      return;
    }
    setDraft(result.data);
    setSessionTtlInput(String(result.data.sessionTtlHours));
    setSubmitted(false);
    toasts.succeed(t('settings.singleSignOn.saved'));
    // Signing out leads to the sign-in page without loading the app again.
    await refreshSiteSettings();
  };

  const test = async () => {
    if (busy) return;
    const issuerError = validateUrl(draft.issuer);
    if (issuerError) {
      setIssuerTestError(issuerError);
      setTestResult(null);
      return;
    }
    setIssuerTestError(null);
    setTesting(true);
    setTestResult(null);
    const result = await testSingleSignOn(draft.issuer);
    setTesting(false);
    setTestResult(result.error ? { ok: false, error: result.error.message } : { ok: true });
  };

  return (
    <form className="grid gap-1" noValidate onSubmit={event => void save(event)}>
      <SettingsExpander
        action={<SettingsSwitch
          checked={draft.enabled}
          disabled={busy}
          label={t('settings.singleSignOn.title')}
          onChange={enabled => patch({ enabled })}
        />}
        contentFlush
        defaultOpen={draft.enabled}
        description={t('settings.singleSignOn.description')}
        header={t('settings.singleSignOn.title')}
        icon={<ShieldGlobe24Regular />}
        revealOn={draft.enabled || saveError !== null || hasVisibleErrors}
      >
        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.publicOrigin)}
              validationState={validationErrors.publicOrigin ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.publicOrigin')}
                autoComplete="off"
                disabled={busy}
                onChange={(_, data) => patch({ publicOrigin: data.value })}
                placeholder={t('settings.singleSignOn.publicOriginPlaceholder')}
                spellCheck={false}
                value={draft.publicOrigin}
              />
            </Field>
          </div>}
          description={t('settings.singleSignOn.publicOriginHint')}
          header={t('settings.singleSignOn.publicOrigin')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <div className={`flex items-center justify-between gap-2 min-w-0 rounded-[var(--winui-control-corner-radius)] border border-solid border-[var(--winui-control-stroke-default)] bg-[var(--winui-subtle-fill-secondary)] pl-3 pr-1 ${CONTROL_ROW_CLASS}`}>
              {redirectUri !== null ? (
                <>
                  <TruncationTooltip content={redirectUri} relationship="label">
                    {ref => <Text block className="winui-focus-rect text-fui-fg2 select-all min-w-0" font="monospace" ref={ref} size={200} tabIndex={0} truncate wrap={false}>{redirectUri}</Text>}
                  </TruncationTooltip>
                  <TooltipIconButton
                    className="flex-none"
                    icon={copyOutcomeIcon(outcomeFor())}
                    label={copyLabel(outcomeFor(), t('ui.copy.action'))}
                    onClick={() => copy(redirectUri)}
                  />
                </>
              ) : (
                <Text className="text-fui-fg3" size={200}>{t('settings.singleSignOn.redirectUriPending')}</Text>
              )}
            </div>
          </div>}
          description={t('settings.singleSignOn.redirectUriHint')}
          header={t('settings.singleSignOn.redirectUri')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.providerName)}
              validationState={validationErrors.providerName ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.providerName')}
                autoComplete="off"
                disabled={busy}
                maxLength={PROVIDER_NAME_MAX_LENGTH}
                onChange={(_, data) => patch({ providerName: data.value })}
                placeholder={t('settings.singleSignOn.providerNamePlaceholder')}
                value={draft.providerName}
              />
            </Field>
          </div>}
          description={t('settings.singleSignOn.providerNameHint')}
          header={t('settings.singleSignOn.providerName')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(effectiveIssuerError)}
              validationState={effectiveIssuerError ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.issuer')}
                autoComplete="off"
                disabled={busy}
                onChange={(_, data) => patch({ issuer: data.value })}
                placeholder={t('settings.singleSignOn.issuerPlaceholder')}
                spellCheck={false}
                value={draft.issuer}
              />
            </Field>
          </div>}
          description={t('settings.singleSignOn.issuerHint')}
          header={t('settings.singleSignOn.issuer')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.clientId)}
              validationState={validationErrors.clientId ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.clientId')}
                autoComplete="off"
                disabled={busy}
                onChange={(_, data) => patch({ clientId: data.value })}
                spellCheck={false}
                value={draft.clientId}
              />
            </Field>
          </div>}
          header={t('settings.singleSignOn.clientId')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.clientSecret)}
              validationState={validationErrors.clientSecret ? 'error' : 'none'}
            >
              <SecretInput
                aria-label={t('settings.singleSignOn.clientSecret')}
                autoComplete="new-password"
                contentAfter={<TooltipIconButton
                  disabled={busy}
                  icon={secretVisible ? <EyeOffRegular /> : <EyeRegular />}
                  label={t(secretVisible ? 'settings.singleSignOn.hideSecret' : 'settings.singleSignOn.showSecret')}
                  onClick={() => setSecretVisible(value => !value)}
                />}
                disabled={busy}
                onChange={(_, data) => patch({ clientSecret: data.value })}
                revealed={secretVisible}
                value={draft.clientSecret}
              />
            </Field>
          </div>}
          header={t('settings.singleSignOn.clientSecret')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.scopes)}
              validationState={validationErrors.scopes ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.scopes')}
                autoComplete="off"
                disabled={busy}
                onChange={(_, data) => patch({ scopes: data.value })}
                placeholder={t('settings.singleSignOn.scopesPlaceholder')}
                spellCheck={false}
                value={draft.scopes}
              />
            </Field>
          </div>}
          description={t('settings.singleSignOn.scopesHint')}
          header={t('settings.singleSignOn.scopes')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.defaultGroupIds)}
              validationState={validationErrors.defaultGroupIds ? 'error' : 'none'}
            >
              <GroupsCombobox
                disabled={busy || (groups.length === 0 && draft.defaultGroupIds.length === 0)}
                groups={groups}
                label={t('settings.singleSignOn.defaultGroups')}
                onChange={ids => patch({ defaultGroupIds: ids.map(Number) })}
                placeholder={t('settings.singleSignOn.chooseGroups')}
                unavailableLabel={id => t('settings.singleSignOn.unavailableGroup', { id })}
                value={draft.defaultGroupIds.map(String)}
              />
            </Field>
            {draft.defaultGroupIds.length === 0 && (
              <Text block className="mt-1 text-fui-fg2" size={200}>
                {t('settings.singleSignOn.defaultGroupsEmptyWarning')}
              </Text>
            )}
          </div>}
          description={groups.length === 0
            ? <Trans i18nKey="settings.singleSignOn.defaultGroupsEmptyHint" components={[<RouteLink key="groups" to="/dashboard/admin/users?tab=groups" />]} />
            : t('settings.singleSignOn.defaultGroupsHint')}
          header={t('settings.singleSignOn.defaultGroups')}
        />

        <SettingsExpanderItem
          action={<div className={CONTROL_SLOT_CLASS}>
            <Field
              validationMessage={formatValidation(validationErrors.sessionTtlHours)}
              validationState={validationErrors.sessionTtlHours ? 'error' : 'none'}
            >
              <Input
                aria-label={t('settings.singleSignOn.sessionTtlHours')}
                disabled={busy}
                inputMode="numeric"
                max={SESSION_MAX_HOURS}
                min={1}
                onChange={(_, data) => setSessionTtlInput(data.value)}
                type="number"
                value={sessionTtlInput}
              />
            </Field>
          </div>}
          description={t('settings.singleSignOn.sessionTtlHoursHint')}
          header={t('settings.singleSignOn.sessionTtlHours')}
        />
      </SettingsExpander>

      {testResult && (
        <OutcomeMessageBar
          intent={testResult.ok ? 'success' : 'error'}
          onDismiss={() => setTestResult(null)}
          title={testResult.ok ? undefined : t('settings.singleSignOn.testFailed')}
        >
          {testResult.ok ? t('settings.singleSignOn.testSucceeded') : testResult.error}
        </OutcomeMessageBar>
      )}

      {saveError && <OutcomeMessageBar onDismiss={() => setSaveError(null)}>{saveError}</OutcomeMessageBar>}

      <div className="flex flex-wrap items-center gap-2 mt-3">
        <Button appearance="primary" disabledFocusable={busy} type="submit">
          {t('settings.singleSignOn.save')}
        </Button>
        <Button
          disabled={draft.issuer.trim() === ''}
          disabledFocusable={busy}
          icon={testing ? <Spinner size="tiny" /> : undefined}
          onClick={() => void test()}
          type="button"
        >{t('settings.singleSignOn.test')}</Button>
      </div>
    </form>
  );
}
