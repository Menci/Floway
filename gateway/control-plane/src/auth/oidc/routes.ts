import type { oidcCompleteBody } from '../../schemas.ts';
import { openSession } from '../session.ts';
import { signInProviderAccount } from './account.ts';
import { readOidcConfig, type OidcConfig } from './config.ts';
import { SignInFailure, type SignInFailureCode } from './failure.ts';
import { beginAuthorization, completeAuthorization } from './provider.ts';
import { storeTransaction, takeTransaction } from './transaction.ts';
import type { User } from '@floway-dev/gateway-repo';
import { backgroundSchedulerFromContext, type AuthedContext, type CtxWithJson } from '@floway-dev/gateway-runtime';

// 401 is absent on purpose: the dashboard treats it as its own session ending.
const FAILURE_RESPONSES = {
  cancelled: { status: 400, error: 'Sign-in was cancelled or refused by the identity provider.' },
  expired: { status: 400, error: 'This sign-in attempt is no longer valid. Start again.' },
  provider_unavailable: { status: 502, error: 'The identity provider could not be reached.' },
  rejected: { status: 403, error: 'The identity provider response could not be verified.' },
  account_removed: { status: 403, error: 'This account was removed.' },
  misconfigured: { status: 500, error: 'Single sign-on is not configured correctly.' },
} as const satisfies Record<SignInFailureCode, { status: number; error: string }>;

// Ending an attempt early or late is ordinary use; the rest needs an operator.
const reportFailure = (failure: SignInFailure): void => {
  if (failure.code !== 'cancelled' && failure.code !== 'expired') console.error('[oidc]', failure.code, failure.message);
};

const resolveConfig = (): OidcConfig | null => {
  try {
    return readOidcConfig();
  } catch (error) {
    throw new SignInFailure('misconfigured', error instanceof Error ? error.message : String(error), { cause: error });
  }
};

const notEnabled = (c: AuthedContext) => c.json({ error: 'Single sign-on is not enabled.' }, 404);

export const startOidcSignIn = async (c: AuthedContext) => {
  c.header('Cache-Control', 'no-store');
  // Unknown until the settings prove readable; the browser then resolves the
  // redirect against the address it is on.
  let origin = '';
  try {
    const config = resolveConfig();
    if (config === null) return notEnabled(c);
    origin = config.origin;
    const { url, transaction } = await beginAuthorization(config, backgroundSchedulerFromContext(c));
    await storeTransaction(c, config, transaction);
    return c.redirect(url);
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    reportFailure(error);
    // This is a page navigation, so the sign-in page reports the failure.
    return c.redirect(`${origin}/?sso_error=${error.code}`);
  }
};

const resolveCallbackUser = async (c: AuthedContext, config: OidcConfig, callback: URLSearchParams): Promise<User> => {
  if (c.req.header('origin') !== config.origin) {
    throw new SignInFailure('rejected', `sign-in completion must come from ${config.origin}`);
  }
  const state = callback.get('state');
  const transaction = state === null ? null : await takeTransaction(c, config, state);
  if (transaction === null) throw new SignInFailure('expired', 'no sign-in attempt matches this callback');
  const account = await completeAuthorization(config, callback, transaction, backgroundSchedulerFromContext(c));
  return await signInProviderAccount(account, config.defaultGroup);
};

export const completeOidcSignIn = async (c: CtxWithJson<typeof oidcCompleteBody>) => {
  c.header('Cache-Control', 'no-store');
  try {
    const config = resolveConfig();
    if (config === null) return notEnabled(c);
    const user = await resolveCallbackUser(c, config, new URLSearchParams(c.req.valid('json').callback));
    return c.json(await openSession(user, new Date(Date.now() + config.sessionTtlMs).toISOString()));
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    reportFailure(error);
    const { status, error: message } = FAILURE_RESPONSES[error.code];
    return c.json({ error: message, code: error.code }, status);
  }
};
