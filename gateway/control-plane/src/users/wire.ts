import type { UserPreferences } from '@floway-dev/gateway-contracts';
import type { ExternalIdentity, User } from '@floway-dev/gateway-repo';

interface SessionCapabilities {
  canViewPermissions: boolean;
  canViewUpstreams: boolean;
}

// The self-description returned by /auth/login and /auth/me. Upstream access is
// expressed as ACL rules rather than a user-level cap, so this carries the
// dashboard surfaces the account may open on top of the shared account fields.
export const userToSessionWire = (
  user: User,
  capabilities: SessionCapabilities,
  preferences: UserPreferences,
  hasExternalIdentity: boolean,
  passkeyCount: number,
) => ({
  id: user.id,
  username: user.username,
  email: user.email,
  isAdmin: user.isAdmin,
  preferences,
  hasExternalIdentity,
  passkeyCount,
  ...capabilities,
});

const userToAccountWire = (user: User, preferences: UserPreferences) => ({
  id: user.id,
  username: user.username,
  email: user.email,
  isAdmin: user.isAdmin,
  preferences,
  createdAt: user.createdAt,
});

// Directory rows describe an account, not the caller's capabilities, so they
// carry no session surface flags. Upstream IdP binding metadata
// (`providerUsername`, independent of the user's Floway email) stays on this
// admin-only directory wire shape instead of `userToAccountWire`, which
// permission delegates also read via `/api/permissions`.
export const userToDirectoryWire = (
  user: User,
  preferences: UserPreferences,
  externalIdentity: ExternalIdentity | null,
  passkeyCount: number,
) => ({
  ...userToAccountWire(user, preferences),
  externalIdentity: externalIdentity === null ? null : { providerUsername: externalIdentity.providerUsername },
  passkeyCount,
});

export const userToAccountWithGroupsWire = (
  user: User,
  groupIds: readonly number[],
  preferences: UserPreferences,
) => ({
  ...userToAccountWire(user, preferences),
  groupIds,
});
