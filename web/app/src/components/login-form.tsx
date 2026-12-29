import { CloudLink20Regular, PersonPasskey20Regular } from '@fluentui/react-icons';
import { useEffect, useState, type FormEvent } from 'react';
import { useFetcher, useNavigate, useSearchParams } from 'react-router';

import {
  abortPendingPasskeyCeremony,
  isPasskeyAutofillSupported,
  signInWithPasskey,
} from '../auth/passkey';
import { SINGLE_SIGN_ON_ERROR_PARAM, singleSignOnFailureMessage } from '../auth/single-sign-on';
import { Trans, useTranslation } from '../i18n/translation';
import { useBootstrapStore } from '../stores/bootstrap-store';
import { usePasskeyUiVariantStore } from '../stores/passkey-ui-variant-store';
import { FlowayLogo } from './logo';
import { Input, CONTROL_ROW_CLASS, OutcomeMessageBar, Panel } from '@floway-dev/web-ui';
import { Button, Field, Spinner } from '@floway-dev/web-winui';

const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;
const EMAIL_MAX_LENGTH = 254;
// Mirrors Zod's default `z.email()` pattern without pulling `zod` into the login bundle.
const EMAIL_PATTERN = /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
const MAX_PASSWORD_LENGTH = 1024;

export interface LoginFormValues {
  username: string;
  password: string;
}

export interface LoginFormErrors {
  username?: string;
  password?: string;
}

export const validateLoginForm = (values: LoginFormValues): LoginFormErrors => {
  const errors: LoginFormErrors = {};
  const identifier = values.username.trim();
  if (identifier !== '') {
    const valid = identifier.includes('@')
      ? identifier.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(identifier)
      : USERNAME_PATTERN.test(identifier);
    if (!valid) {
      errors.username = 'common.validation.loginIdentifier';
    }
  }
  if (values.password.length > MAX_PASSWORD_LENGTH) {
    errors.password = 'common.validation.passwordMax';
  } else if (identifier && !values.password) {
    errors.password = 'common.validation.passwordRequired';
  }
  return errors;
};

export interface LoginActionData {
  ok: false;
  values: Pick<LoginFormValues, 'username'>;
  error: string;
  /** Whether the gateway rejected the credentials rather than failing to answer. */
  credentials: boolean;
}

export function LoginForm() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const fetcher = useFetcher<LoginActionData>();
  const singleSignOn = useBootstrapStore(state => state.singleSignOn);
  const passkey = useBootstrapStore(state => state.passkey);
  const publicOrigin = useBootstrapStore(state => state.publicOrigin);
  const loginVariant = usePasskeyUiVariantStore(state => state.login);
  const [searchParams, setSearchParams] = useSearchParams();
  const singleSignOnError = searchParams.get(SINGLE_SIGN_ON_ERROR_PARAM);
  const clearSingleSignOnError = () => setSearchParams(current => {
    const params = new URLSearchParams(current);
    params.delete(SINGLE_SIGN_ON_ERROR_PARAM);
    return params;
  }, { replace: true });
  const isSubmitting = fetcher.state !== 'idle';
  // The fetcher keeps its last response for as long as it lives, so a bar read
  // straight off it has no state a dismiss could clear. Each response is taken
  // into state during render rather than in an effect, so the bar and the
  // response it reports are painted together.
  const [serverError, setServerError] = useState<string | null>(null);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [reportedResponse, setReportedResponse] = useState(fetcher.data);
  if (reportedResponse !== fetcher.data) {
    setReportedResponse(fetcher.data);
    const failure = fetcher.data?.ok === false ? fetcher.data : null;
    setServerError(failure && !failure.credentials ? failure.error : null);
    setCredentialError(failure?.credentials === true ? failure.error : null);
  }

  const [values, setValues] = useState<LoginFormValues>({ username: '', password: '' });
  const [errors, setErrors] = useState<LoginFormErrors>({});
  const [submitted, setSubmitted] = useState(false);
  const [isRedirecting, setIsRedirecting] = useState(false);
  const [isPasskeyPending, setIsPasskeyPending] = useState(false);

  // Restoring the sign-in page from bfcache after backing out of the provider
  // should clear the in-flight redirect spinner.
  useEffect(() => {
    const onPageShow = () => setIsRedirecting(false);
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  // Start passive Conditional UI autofill when passkeys are active on this origin.
  useEffect(() => {
    if (passkey === null || publicOrigin === null) return;
    if (typeof window === 'undefined' || window.location.origin !== publicOrigin) return;
    let active = true;
    void (async () => {
      if (!(await isPasskeyAutofillSupported()) || !active) return;
      const result = await signInWithPasskey({ useBrowserAutofill: true });
      if (!active) return;
      if (result.status === 'ok') {
        void navigate('/dashboard/playground', { replace: true });
      } else if (result.status === 'error') {
        setPasskeyError(result.messageKey ? t(result.messageKey) : (result.message ?? t('auth.passkey.failed')));
      }
    })();
    return () => {
      active = false;
      void abortPendingPasskeyCeremony();
    };
  }, [navigate, passkey, publicOrigin, t]);

  const isBusy = isSubmitting || isRedirecting || isPasskeyPending;

  const updateField = (field: keyof LoginFormValues, value: string) => {
    const next = { ...values, [field]: value };
    setValues(next);
    if (submitted) setErrors(validateLoginForm(next));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // The submit button stays focusable while busy (disabledFocusable),
    // so the form's own submission path stays open.
    if (isBusy) return;
    setSubmitted(true);
    setPasskeyError(null);
    const nextErrors = validateLoginForm(values);
    setErrors(nextErrors);
    if (nextErrors.username || nextErrors.password) return;
    if (singleSignOnError !== null) clearSingleSignOnError();
    void fetcher.submit(
      {
        username: values.username.trim(),
        password: values.password,
      },
      { method: 'post' },
    );
  };

  const handlePasskeySignIn = async () => {
    if (isBusy || passkey === null) return;
    if (singleSignOnError !== null) clearSingleSignOnError();
    setServerError(null);
    setCredentialError(null);
    setPasskeyError(null);

    if (publicOrigin !== null && typeof window !== 'undefined' && window.location.origin !== publicOrigin) {
      setPasskeyError(t('auth.passkey.originMismatch', { origin: publicOrigin }));
      return;
    }

    setIsPasskeyPending(true);
    try {
      await abortPendingPasskeyCeremony();
      const result = await signInWithPasskey({ useBrowserAutofill: false });
      if (result.status === 'ok') {
        void navigate('/dashboard/playground', { replace: true });
      } else if (result.status === 'error') {
        setPasskeyError(result.messageKey ? t(result.messageKey) : (result.message ?? t('auth.passkey.failed')));
      }
    } finally {
      setIsPasskeyPending(false);
    }
  };

  const usernameError = errors.username;
  const passwordMessage = errors.password ?? credentialError ?? null;
  const showPasskey = passkey !== null;
  const showDivider = singleSignOn !== null || (showPasskey && loginVariant === 'divider-group');

  const passkeyButton = (labelKey: 'auth.passkey.action' | 'auth.passkey.shortAction', className: string) => (
    <Button
      className={className}
      disabledFocusable={isBusy}
      icon={isPasskeyPending ? <Spinner size="tiny" /> : <PersonPasskey20Regular />}
      onClick={() => void handlePasskeySignIn()}
      type="button"
    >
      {t(labelKey)}
    </Button>
  );

  return (
    <Panel className="relative w-[min(440px,100%)]">
      <header className="flex items-center">
        <FlowayLogo />
      </header>

      {serverError && (
        <OutcomeMessageBar className="mt-4" onDismiss={() => setServerError(null)}>
          {t(serverError)}
        </OutcomeMessageBar>
      )}
      {passkeyError && (
        <OutcomeMessageBar className="mt-4" onDismiss={() => setPasskeyError(null)}>
          {passkeyError}
        </OutcomeMessageBar>
      )}
      {singleSignOnError !== null && (
        <OutcomeMessageBar className="mt-4" onDismiss={clearSingleSignOnError}>
          {t(singleSignOnFailureMessage(singleSignOnError))}
        </OutcomeMessageBar>
      )}

      {/* The first Field carries 12px of its own above its label, so no gap is
          stated from the mark to it -- stating 12 here would read as 24. */}
      <form
        className="mx-auto grid w-full max-w-full gap-5"
        onSubmit={handleSubmit}
      >
        <Field
          label={t('auth.login.identifier')}
          validationMessage={usernameError ? t(usernameError) : undefined}
          validationState={usernameError ? 'error' : 'none'}
        >
          <Input
            autoCapitalize="none"
            autoComplete={showPasskey ? 'username webauthn' : 'username'}
            autoFocus
            disabled={isBusy}
            name="username"
            onChange={(_, data) => updateField('username', data.value)}
            spellCheck={false}
            value={values.username}
          />
        </Field>

        <Field
          label={t('auth.login.password')}
          validationMessage={passwordMessage === null ? undefined : t(passwordMessage)}
          validationState={passwordMessage === null ? 'error' : 'none'}
        >
          <Input
            autoComplete="current-password"
            disabled={isBusy}
            name="password"
            onChange={(_, data) => updateField('password', data.value)}
            type="password"
            value={values.password}
          />
        </Field>

        {showPasskey && loginVariant === 'inline-pair' ? (
          <div className="mt-3.5 grid grid-cols-[auto_1fr] gap-2 max-[360px]:grid-cols-1">
            {passkeyButton('auth.passkey.shortAction', CONTROL_ROW_CLASS)}
            <Button
              appearance="primary"
              className={`w-full ${CONTROL_ROW_CLASS}`}
              disabledFocusable={isBusy}
              type="submit"
            >
              {t('auth.login.submit')}
            </Button>
          </div>
        ) : showPasskey && loginVariant === 'below-submit' ? (
          <div className="mt-3.5 grid gap-2">
            <Button
              appearance="primary"
              className={`w-full ${CONTROL_ROW_CLASS}`}
              disabledFocusable={isBusy}
              type="submit"
            >
              {t('auth.login.submit')}
            </Button>
            {passkeyButton('auth.passkey.action', `w-full ${CONTROL_ROW_CLASS}`)}
          </div>
        ) : (
          <Button
            appearance="primary"
            className={`mt-3.5 w-full ${CONTROL_ROW_CLASS}`}
            disabledFocusable={isBusy}
            type="submit"
          >
            {t('auth.login.submit')}
          </Button>
        )}

        <p className="m-0 text-center text-fui-base200 leading-[var(--lineHeightBase300)] text-fui-fg2">
          <Trans
            i18nKey="auth.adminKeyHint"
            components={{
              adminKey: (
                <code />
              ),
            }}
          />
        </p>
      </form>

      {showDivider && (
        <>
          <div className="my-1 flex items-center gap-3" role="separator">
            <span className="flex-1 border-t border-t-solid border-fui-divider" />
            <span className="text-fui-base200 text-fui-fg3">{t('auth.singleSignOn.divider')}</span>
            <span className="flex-1 border-t border-t-solid border-fui-divider" />
          </div>
          <div className="grid gap-2">
            {showPasskey && loginVariant === 'divider-group' && passkeyButton('auth.passkey.action', `w-full ${CONTROL_ROW_CLASS}`)}
            {singleSignOn && (
              /* A document navigation: the gateway answers it with a redirect to
                 the identity provider. */
              <Button
                as="a"
                className={`w-full ${CONTROL_ROW_CLASS}`}
                disabledFocusable={isBusy}
                href={singleSignOn.startUrl}
                icon={isRedirecting ? <Spinner size="tiny" /> : <CloudLink20Regular />}
                onClick={() => setIsRedirecting(true)}
              >
                {t('auth.singleSignOn.action', { provider: singleSignOn.providerName })}
              </Button>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}
