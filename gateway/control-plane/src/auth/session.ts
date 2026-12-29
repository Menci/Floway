import { canViewPermissions } from '../access-control/permission-view.ts';
import { canViewUpstreams } from '../access-control/upstream-edit.ts';
import { userToSessionWire } from '../users/wire.ts';
import { getRepo, type User } from '@floway-dev/gateway-repo';

export const describeSessionUser = async (user: User) => {
  const repo = getRepo();
  const [canViewPermissionsValue, canViewUpstreamsValue, preferences, externalIdentity, passkeys] = await Promise.all([
    canViewPermissions(user),
    canViewUpstreams(user),
    repo.userPreferences.get(user.id),
    repo.externalIdentities.getByUserId(user.id),
    repo.passkeys.listByUserId(user.id),
  ]);
  return userToSessionWire(
    user,
    { canViewPermissions: canViewPermissionsValue, canViewUpstreams: canViewUpstreamsValue },
    preferences,
    externalIdentity !== null,
    passkeys.length,
  );
};

// The one response shape every sign-in path returns to the dashboard. Each path
// states when its session ends; null never does.
export const openSession = async (user: User, expiresAt: string | null) => {
  const [session, sessionUser] = await Promise.all([
    getRepo().sessions.create(user.id, expiresAt),
    describeSessionUser(user),
  ]);
  return { token: session.id, user: sessionUser };
};
