import type { AuthUser } from '../src/api/auth';
import { useAuthStore } from '../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';

export const testSessionUser = (overrides: Partial<AuthUser> = {}): AuthUser => ({
  id: 1,
  username: 'admin',
  email: null,
  isAdmin: true,
  canViewPermissions: true,
  canViewUpstreams: true,
  hasExternalIdentity: false,
  passkeyCount: 0,
  preferences: { ...defaultUserPreferences },
  ...overrides,
});

// Components that read the signed-in account's preferences need a session to
// read. A suite that exercises the session itself leaves this alone.
export const primeDefaultSession = (): void => {
  useAuthStore.getState().primeFromLogin({ token: 'test-session', user: testSessionUser() });
};
