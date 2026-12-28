import type { completeSingleSignOn } from '../api/auth';
import type { TranslationKey } from '../i18n/translation';

type CompletionError = NonNullable<Awaited<ReturnType<typeof completeSingleSignOn>>['error']>;
type FailureCode = Extract<CompletionError['raw'], { code: string }>['code'];

// The sign-in page's query parameter. The gateway writes it too, when it cannot
// send the browser on to the identity provider.
export const SINGLE_SIGN_ON_ERROR_PARAM = 'sso_error';

const FAILURE_MESSAGES = {
  cancelled: 'auth.singleSignOn.failure.cancelled',
  expired: 'auth.singleSignOn.failure.expired',
  provider_unavailable: 'auth.singleSignOn.failure.providerUnavailable',
  rejected: 'auth.singleSignOn.failure.rejected',
  account_removed: 'auth.singleSignOn.failure.accountRemoved',
  misconfigured: 'auth.singleSignOn.failure.misconfigured',
} as const satisfies Record<FailureCode, TranslationKey>;

/** The sign-in page's address for a failed completion. */
export const singleSignOnFailurePath = ({ raw }: CompletionError): string => {
  // A proxy's error page or a transport failure carries no code.
  const code = typeof raw === 'object' && raw !== null && 'code' in raw ? raw.code : 'unknown';
  return `/?${new URLSearchParams({ [SINGLE_SIGN_ON_ERROR_PARAM]: code }).toString()}`;
};

// The code comes out of the address bar, so anything outside the table gets the
// general message and is never shown itself.
export const singleSignOnFailureMessage = (code: string) =>
  Object.hasOwn(FAILURE_MESSAGES, code) ? FAILURE_MESSAGES[code as FailureCode] : 'auth.login.genericError' as const;
