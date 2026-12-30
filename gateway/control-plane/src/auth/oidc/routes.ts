import type { Context } from 'hono';

import type { oidcCompleteBody } from '../../schemas.ts';
import { openSession } from '../session.ts';
import { signInProviderAccount } from './account.ts';
import { loadOidcConfig, type OidcConfig } from './config.ts';
import { SignInFailure, type SignInFailureCode } from './failure.ts';
import { beginAuthorization, completeAuthorization } from './provider.ts';
import { storeTransaction, takeTransaction, type SignInTransaction } from './transaction.ts';
import { parseReturnTo, RETURN_TO_PARAM, signInPath } from '@floway-dev/gateway-contracts';
import { backgroundSchedulerFromContext, type CtxWithJson } from '@floway-dev/gateway-runtime';

export const OIDC_START_PATH = '/auth/oidc/start';

// 401 is absent on purpose: the dashboard treats it as its own session ending.
const FAILURE_RESPONSES = {
  cancelled: { status: 400, error: 'Sign-in was cancelled or refused by the identity provider.' },
  expired: { status: 400, error: 'This sign-in attempt is no longer valid. Start again.' },
  provider_unavailable: { status: 502, error: 'The identity provider could not be reached.' },
  rejected: { status: 403, error: 'The identity provider response could not be verified.' },
  account_removed: { status: 403, error: 'This account was removed.' },
  misconfigured: { status: 500, error: 'Single sign-on is not configured correctly.' },
} as const satisfies Record<SignInFailureCode, { status: number; error: string }>;

const reportFailure = (failure: SignInFailure): void => {
  if (failure.code !== 'cancelled' && failure.code !== 'expired') console.error('[oidc]', failure.code, failure.message);
};

const notEnabled = (c: Context) => c.json({ error: 'Single sign-on is not enabled.' }, 404);

export const startOidcSignIn = async (c: Context) => {
  c.header('Cache-Control', 'no-store');
  const config = await loadOidcConfig();
  if (config === null) return notEnabled(c);
  const returnTo = parseReturnTo(c.req.query(RETURN_TO_PARAM));
  try {
    const { url, transaction } = await beginAuthorization(config, backgroundSchedulerFromContext(c));
    await storeTransaction(c, config, { ...transaction, returnTo });
    return c.redirect(url);
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    reportFailure(error);
    // This is a page navigation, so the sign-in page reports the failure.
    return c.redirect(`${config.publicOrigin}${signInPath({ ssoError: error.code, returnTo })}`);
  }
};

const resolveCallbackAttempt = async (
  c: Context,
  config: OidcConfig,
  callback: URLSearchParams,
): Promise<SignInTransaction> => {
  if (c.req.header('origin') !== config.publicOrigin) {
    throw new SignInFailure('rejected', `sign-in completion must come from ${config.publicOrigin}`);
  }
  const state = callback.get('state');
  const transaction = state === null ? null : await takeTransaction(c, config, state);
  if (transaction === null) throw new SignInFailure('expired', 'no sign-in attempt matches this callback');
  return transaction;
};

export const completeOidcSignIn = async (c: CtxWithJson<typeof oidcCompleteBody>) => {
  c.header('Cache-Control', 'no-store');
  const config = await loadOidcConfig();
  if (config === null) return notEnabled(c);
  let returnTo: string | null = null;
  try {
    const callback = new URLSearchParams(c.req.valid('json').callback);
    const transaction = await resolveCallbackAttempt(c, config, callback);
    returnTo = transaction.returnTo;
    const account = await completeAuthorization(config, callback, transaction, backgroundSchedulerFromContext(c));
    const user = await signInProviderAccount(account, config.defaultGroupIds);
    const session = await openSession(user, new Date(Date.now() + config.sessionTtlMs).toISOString());
    return c.json({ ...session, returnTo });
  } catch (error) {
    if (!(error instanceof SignInFailure)) throw error;
    reportFailure(error);
    const { status, error: message } = FAILURE_RESPONSES[error.code];
    return c.json({ error: message, code: error.code, returnTo }, status);
  }
};
