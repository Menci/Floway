export type SignInFailureCode =
  | 'cancelled'
  | 'expired'
  | 'provider_unavailable'
  | 'rejected'
  | 'account_removed'
  | 'misconfigured';

// A sign-in that ended for a known reason. `message` is for the operator's log
// only; the browser receives nothing but `code`.
export class SignInFailure extends Error {
  override readonly name = 'SignInFailure';

  constructor(readonly code: SignInFailureCode, message: string) {
    super(message);
  }
}

// The OAuth library attaches the token response, the ID token claims, or the
// callback parameters to an error as `cause`, and both console.error and
// internalErrorResponse print causes. Only the error's own fixed text and stack
// are carried over.
export const withoutCause = (code: SignInFailureCode, error: unknown): SignInFailure => {
  if (error instanceof SignInFailure) return error;
  if (!(error instanceof Error)) return new SignInFailure(code, 'non-error thrown by the OIDC client');
  const failure = new SignInFailure(code, `${error.name}: ${error.message}`);
  if (error.stack !== undefined) failure.stack = error.stack;
  return failure;
};
