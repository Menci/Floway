export type SignInFailureCode =
  | 'cancelled'
  | 'expired'
  | 'provider_unavailable'
  | 'rejected'
  | 'account_removed'
  | 'misconfigured';

// A sign-in that ended for a known reason. The browser receives nothing but
// `code`, and the operator's log nothing but `code` and `message`: the errors in
// `cause` hold tokens and claims.
export class SignInFailure extends Error {
  override readonly name = 'SignInFailure';

  constructor(readonly code: SignInFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
