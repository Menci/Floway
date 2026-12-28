export type SignInFailureCode =
  | 'cancelled'
  | 'expired'
  | 'provider_unavailable'
  | 'rejected'
  | 'account_removed'
  | 'misconfigured';

// A sign-in that ended for a known reason. The browser receives nothing but
// `code`; the rest is for the operator's log. `message` states the whole reason
// by itself, since the log of a deployed Worker keeps an error's name and
// message and drops its cause.
export class SignInFailure extends Error {
  override readonly name = 'SignInFailure';

  constructor(readonly code: SignInFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
