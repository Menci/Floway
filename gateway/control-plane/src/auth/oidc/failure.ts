export type SignInFailureCode =
  | 'cancelled'
  | 'expired'
  | 'provider_unavailable'
  | 'rejected'
  | 'account_removed'
  | 'misconfigured';

// A known OIDC failure. User sign-in responses expose only `code` (redirect or
// static error copy), operator logs and admin discovery diagnostics read
// `message`, and `cause` is never logged or returned because oauth4webapi
// errors can hold tokens, authorization codes, and ID token claims.
export class SignInFailure extends Error {
  override readonly name = 'SignInFailure';

  constructor(readonly code: SignInFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
