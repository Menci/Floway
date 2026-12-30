import { redirect } from 'react-router';

import type { AuthUser } from '../api/auth';
import { signInPathForRequest } from '../auth/return-to';
import { getSessionToken } from '../auth/session';
import { useAuthStore } from '../stores/auth-store';

// The one dashboard page every signed-in account can open.
const OPERATOR_LANDING = '/dashboard/services/api-keys';

// React Router runs matched loaders in parallel, so a child page's own gate is
// not redundant with the layout route's.
export const requireDashboardSession = (request: Request): void => {
  if (!getSessionToken()) throw redirect(signInPathForRequest(request));
};

// For a loader that reads the account itself -- which view it may ask for, what
// it may group by. The layout route resolves the same session in parallel and
// puts it in the outlet context, so a component takes the user from there
// rather than from its own loader.
export const requireDashboardUser = async (request: Request): Promise<AuthUser> => {
  requireDashboardSession(request);
  const user = await useAuthStore.getState().initialize();
  if (user) return user;
  const error = useAuthStore.getState().error;
  if (error) throw new Error(error.message, { cause: error });
  throw redirect(signInPathForRequest(request));
};

export const requireDashboardAdmin = async (request: Request): Promise<void> => {
  const user = await requireDashboardUser(request);
  if (!user.isAdmin) throw redirect(OPERATOR_LANDING);
};

export const requireDashboardPermissions = async (request: Request): Promise<AuthUser> => {
  const user = await requireDashboardUser(request);
  if (!user.canViewPermissions) throw redirect(OPERATOR_LANDING);
  return user;
};
