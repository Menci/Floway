import { CloudLink24Regular, EyeOffRegular, EyeRegular } from '@fluentui/react-icons';
import { useState, type FormEvent } from 'react';

import { putSingleSignOn, testSingleSignOn, type SingleSignOnSettings } from '../../api/single-sign-on';
import { Trans, useTranslation, type TFunction } from '../../i18n/translation';
import { useBootstrapStore } from '../../stores/bootstrap-store';
import { GroupsCombobox, type GroupOption } from '../groups/field';
import {
  hasOpenIdScope,
  parseSignInUrl,
  SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH,
  SINGLE_SIGN_ON_SESSION_MAX_HOURS,
  type SignInUrlError,
} from '@floway-dev/gateway-contracts';
import {
  copyOutcomeIcon,
  Input,
  OutcomeMessageBar,
  RouteLink,
  SecretInput,
  SETTINGS_READOUT_MAX_WIDTH_CLASS,
  SettingsExpander,
  SettingsExpanderItem,
  SettingsSwitch,
  TooltipIconButton,
  TruncationTooltip,
  useCopyLabel,
  useCopyToClipboard,
  useDangerTextClass,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { Button, Field, Spinner, Text, makeStyles, mergeClasses } from '@floway-dev/web-winui';

const useStyles = makeStyles({
  // Truncate from the start so the trailing `/login/callback` path stays
  // visible on long origins; `<bdi>` inside keeps URL punctuation in natural
  // LTR order without inserting invisible bidi control characters.
  redirectUriText: {
    direction: 'rtl',
    textAlign: 'left',
  },
});

type ValidationErrors = Partial<Record<Exclude<keyof SingleSignOnSettings, 'enabled'>, string>> & {
  sitePublicOrigin?: string;
};

const urlErrorKey = (error: SignInUrlError) =>
  error === 'invalid'
    ? 'settings.singleSignOn.validation.urlInvalid' as const
    : 'settings.singleSignOn.validation.urlHttpsRequired' as const;

const parseSessionHours = (raw: string): number | null => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const hours = Number(trimmed);
  return hours >= 1 && hours <= SINGLE_SIGN_ON_SESSION_MAX_HOURS ? hours : null;
};

const initialDraftFor = (settings: SingleSignOnSettings): SingleSignOnSettings => ({
  ...settings,
  defaultGroupIds: [...settings.defaultGroupIds],
});

const validateDraft = (
  draft: SingleSignOnSettings,
  sessionTtlInput: string,
  groups: readonly GroupOption[],
  sitePublicOrigin: string | null,
  t: TFunction,
): ValidationErrors => {
  const errors: ValidationErrors = {};
  if (draft.providerName.trim().length > SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH) {
    errors.providerName = t('settings.singleSignOn.validation.providerNameMax', { max: SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH });
  }
  if (parseSessionHours(sessionTtlInput) === null) {
    errors.sessionTtlHours = t('settings.singleSignOn.validation.sessionHours', { max: SINGLE_SIGN_ON_SESSION_MAX_HOURS });
  }
  if (!draft.enabled) return errors;

  if (sitePublicOrigin === null) {
    errors.sitePublicOrigin = t('settings.singleSignOn.validation.sitePublicOriginRequired');
  }

  if (draft.providerName.trim() === '') errors.providerName = t('settings.singleSignOn.validation.required');

  if (draft.issuer.trim() === '') {
    errors.issuer = t('settings.singleSignOn.validation.required');
  } else {
    const parsedIssuer = parseSignInUrl(draft.issuer);
    if (parsedIssuer.error !== null) errors.issuer = t(urlErrorKey(parsedIssuer.error));
  }

  if (draft.clientId.trim() === '') errors.clientId = t('settings.singleSignOn.validation.required');
  if (draft.clientSecret.trim() === '') errors.clientSecret = t('settings.singleSignOn.validation.required');

  if (!hasOpenIdScope(draft.scopes)) {
    errors.scopes = t('settings.singleSignOn.validation.scopesOpenid');
  }

  const activeGroupIds = new Set(groups.map(group => group.id));
  if (draft.defaultGroupIds.some(id => !activeGroupIds.has(id))) {
    errors.defaultGroupIds = t('settings.singleSignOn.validation.unavailableGroups');
  }

  return errors;
};

type DiscoveryTestResult = { ok: true } | { ok: false; error: string };

export function SingleSignOnSection({ groups, initialSettings, sitePublicOrigin }: {
  groups: readonly GroupOption[];
  initialSettings: SingleSignOnSettings;
  sitePublicOrigin: string | null;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const toasts = useOutcomeToasts();
  const dangerTextClass = useDangerTextClass();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  const refreshBootstrap = useBootstrapStore(state => state.refresh);

  const [prevInitial, setPrevInitial] = useState(initialSettings);
  const [draft, setDraft] = useState<SingleSignOnSettings>(() => initialDraftFor(initialSettings));
  const [sessionTtlInput, setSessionTtlInput] = useState(() => String(initialSettings.sessionTtlHours));
  const [submitted, setSubmitted] = useState(false);
  const [secretVisible, setSecretVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<DiscoveryTestResult | null>(null);
  const [issuerTestError, setIssuerTestError] = useState<SignInUrlError | null>(null);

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

  const redirectUri = sitePublicOrigin === null ? null : `${sitePublicOrigin}/login/callback`;
  const validationErrors = submitted ? validateDraft(draft, sessionTtlInput, groups, sitePublicOrigin, t) : {};
  const effectiveIssuerError = validationErrors.issuer ?? (issuerTestError === null ? undefined : t(urlErrorKey(issuerTestError)));
  const hasVisibleErrors = Object.keys(validationErrors).length > 0 || issuerTestError !== null;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // disabledFocusable leaves the submit button interactive while busy, so this guard makes repeat presses inert.
    if (busy) return;
    setSubmitted(true);
    setIssuerTestError(null);
    const errors = validateDraft(draft, sessionTtlInput, groups, sitePublicOrigin, t);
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
    await refreshBootstrap();
  };

  const test = async () => {
    const parsedIssuer = parseSignInUrl(draft.issuer);
    if (parsedIssuer.error !== null) {
      setIssuerTestError(parsedIssuer.error);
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
    <form aria-label={t('settings.singleSignOn.section')} className="grid gap-1" noValidate onSubmit={event => void save(event)}>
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
        icon={<CloudLink24Regular />}
        revealOn={hasVisibleErrors}
        toggledOn={draft.enabled}
      >
        <SettingsExpanderItem
          action={redirectUri !== null ? (
            <div className={`flex items-center gap-1 min-w-0 ${SETTINGS_READOUT_MAX_WIDTH_CLASS}`}>
              <TruncationTooltip content={redirectUri} relationship="label">
                {ref => (
                  <Text
                    block
                    className={mergeClasses('winui-focus-rect text-fui-fg2 select-all min-w-0', styles.redirectUriText)}
                    font="monospace"
                    ref={ref}
                    size={200}
                    tabIndex={0}
                    truncate
                    wrap={false}
                  >
                    <bdi>{redirectUri}</bdi>
                  </Text>
                )}
              </TruncationTooltip>
              <TooltipIconButton
                className="flex-none"
                icon={copyOutcomeIcon(outcomeFor())}
                label={copyLabel(outcomeFor(), t('ui.copy.action'))}
                onClick={() => copy(redirectUri)}
              />
            </div>
          ) : (
            <Text className="text-fui-fg3" size={300}>{t('settings.singleSignOn.redirectUriUnset')}</Text>
          )}
          description={validationErrors.sitePublicOrigin ? (
            <Text className={dangerTextClass} size={200}>{validationErrors.sitePublicOrigin}</Text>
          ) : redirectUri === null ? (
            t('settings.singleSignOn.redirectUriPending')
          ) : (
            t('settings.singleSignOn.redirectUriHint')
          )}
          header={t('settings.singleSignOn.redirectUri')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.providerName}
            validationState={validationErrors.providerName ? 'error' : 'none'}
          >
            <Input
              aria-label={t('settings.singleSignOn.providerName')}
              autoComplete="off"
              disabled={busy}
              maxLength={SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH}
              onChange={(_, data) => patch({ providerName: data.value })}
              placeholder={t('settings.singleSignOn.providerNamePlaceholder')}
              value={draft.providerName}
            />
          </Field>}
          description={t('settings.singleSignOn.providerNameHint')}
          header={t('settings.singleSignOn.providerName')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={effectiveIssuerError}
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
          </Field>}
          description={t('settings.singleSignOn.issuerHint')}
          header={t('settings.singleSignOn.issuer')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.clientId}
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
          </Field>}
          header={t('settings.singleSignOn.clientId')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.clientSecret}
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
          </Field>}
          header={t('settings.singleSignOn.clientSecret')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.scopes}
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
          </Field>}
          description={t('settings.singleSignOn.scopesHint')}
          header={t('settings.singleSignOn.scopes')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.defaultGroupIds}
            validationState={validationErrors.defaultGroupIds ? 'error' : 'none'}
          >
            <GroupsCombobox
              allSelectedMessage={t('settings.singleSignOn.allGroupsSelected')}
              disabled={busy || (groups.length === 0 && draft.defaultGroupIds.length === 0)}
              groups={groups}
              label={t('settings.singleSignOn.defaultGroups')}
              onChange={ids => patch({ defaultGroupIds: ids })}
              placeholder={t('settings.singleSignOn.chooseGroups')}
              removeLabel={name => t('settings.singleSignOn.removeGroup', { name })}
              unavailableLabel={id => t('settings.singleSignOn.unavailableGroup', { id: String(id) })}
              value={draft.defaultGroupIds}
            />
          </Field>}
          description={groups.length === 0
            ? <Trans i18nKey="settings.singleSignOn.defaultGroupsEmptyHint" components={[<RouteLink key="groups" to="/dashboard/admin/users?tab=groups" />]} />
            : draft.defaultGroupIds.length === 0
              ? t('settings.singleSignOn.defaultGroupsEmptyWarning')
              : t('settings.singleSignOn.defaultGroupsHint')}
          header={t('settings.singleSignOn.defaultGroups')}
        />

        <SettingsExpanderItem
          action={<Field
            validationMessage={validationErrors.sessionTtlHours}
            validationState={validationErrors.sessionTtlHours ? 'error' : 'none'}
          >
            <Input
              aria-label={t('settings.singleSignOn.sessionTtlHours')}
              disabled={busy}
              inputMode="numeric"
              max={SINGLE_SIGN_ON_SESSION_MAX_HOURS}
              min={1}
              onChange={(_, data) => setSessionTtlInput(data.value)}
              type="number"
              value={sessionTtlInput}
            />
          </Field>}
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
          {t('ui.save')}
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
