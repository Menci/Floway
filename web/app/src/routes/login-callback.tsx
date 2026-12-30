import { replace } from 'react-router';

import { completeSingleSignOn } from '../api/auth';
import { resolvePostLoginTarget, SIGNED_IN_LANDING } from '../auth/return-to';
import { getSessionToken } from '../auth/session';
import { singleSignOnFailurePath } from '../auth/single-sign-on';
import { useAuthStore } from '../stores/auth-store';
import type { Route } from './+types/login-callback';

// Every way out replaces this history entry, whose address carries the
// authorization code.
export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  const result = await completeSingleSignOn(new URL(request.url).search);
  if (!result.error) {
    useAuthStore.getState().primeFromLogin(result.data);
    throw replace(resolvePostLoginTarget(result.data.returnTo));
  }
  // Going back to the provider after signing in lands here with a spent code.
  // The session is unaffected, and the sign-in page would only turn it away.
  throw replace(getSessionToken() ? SIGNED_IN_LANDING : singleSignOnFailurePath(result.error));
}
