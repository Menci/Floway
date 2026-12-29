import { useState, type FormEvent } from 'react';
import { useFetcher } from 'react-router';

import { Trans, useTranslation } from '../i18n/translation';
import { FlowayLogo } from './logo';
import { Input, CONTROL_ROW_CLASS, OutcomeMessageBar, Panel } from '@floway-dev/web-ui';
import { Button, Field } from '@floway-dev/web-winui';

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
  const fetcher = useFetcher<LoginActionData>();
  const isSubmitting = fetcher.state !== 'idle';
  // The fetcher keeps its last response for as long as it lives, so a bar read
  // straight off it has no state a dismiss could clear. Each response is taken
  // into state during render rather than in an effect, so the bar and the
  // response it reports are painted together.
  const [serverError, setServerError] = useState<string | null>(null);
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

  const updateField = (field: keyof LoginFormValues, value: string) => {
    const next = { ...values, [field]: value };
    setValues(next);
    if (submitted) setErrors(validateLoginForm(next));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitted(true);
    const nextErrors = validateLoginForm(values);
    setErrors(nextErrors);
    if (nextErrors.username || nextErrors.password) return;
    // The submit button stays focusable while in flight (disabledFocusable),
    // so the form's own submission path stays open.
    if (isSubmitting) return;
    void fetcher.submit(
      {
        username: values.username.trim(),
        password: values.password,
      },
      { method: 'post' },
    );
  };

  const usernameError = errors.username;
  const passwordMessage = errors.password ?? credentialError ?? null;

  return (
    <Panel className="relative w-[min(440px,100%)]">
      <header className="flex items-center">
        <FlowayLogo />
      </header>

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
            autoComplete="username"
            autoFocus
            disabled={isSubmitting}
            name="username"
            onChange={(_, data) => updateField('username', data.value)}
            spellCheck={false}
            value={values.username}
          />
        </Field>

        <Field
          label={t('auth.login.password')}
          validationMessage={passwordMessage === null ? undefined : t(passwordMessage)}
          validationState={passwordMessage === null ? 'none' : 'error'}
        >
          <Input
            autoComplete="current-password"
            disabled={isSubmitting}
            name="password"
            onChange={(_, data) => updateField('password', data.value)}
            type="password"
            value={values.password}
          />
        </Field>

        {/* Full width so the submit sits flush under the fields above it. */}
        <Button
          appearance="primary"
          className={`mt-3.5 w-full ${CONTROL_ROW_CLASS}`}
          disabledFocusable={isSubmitting}
          type="submit"
        >
          {t('auth.login.submit')}
        </Button>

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

      {serverError && (
        <OutcomeMessageBar className="mt-[18px]" onDismiss={() => setServerError(null)}>
          {t(serverError)}
        </OutcomeMessageBar>
      )}
    </Panel>
  );
}
