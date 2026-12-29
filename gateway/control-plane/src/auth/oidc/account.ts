import { generateApiKeyToken } from '../../shared/api-key-tokens.ts';
import { SignInFailure } from './failure.ts';
import type { ProviderAccount } from './provider.ts';
import { generateServerSecret, getRepo, type ExternalIdentity, type User } from '@floway-dev/gateway-repo';

const USERNAME_MAX_LENGTH = 64;
const MAX_USERNAME_ATTEMPTS = 100;

const baseUsername = (preferred: string | null): string =>
  (preferred ?? '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, USERNAME_MAX_LENGTH) || 'sso-user';

const numberedUsername = (base: string, attempt: number): string => {
  if (attempt === 1) return base;
  const suffix = `-${attempt}`;
  return `${base.slice(0, USERNAME_MAX_LENGTH - suffix.length)}${suffix}`;
};

const activeBoundUser = async (identity: ExternalIdentity): Promise<User> => {
  const user = await getRepo().users.getById(identity.userId);
  // The binding outlives a deleted user on purpose. Provisioning a replacement
  // here would let someone an administrator removed back in; an administrator
  // releases the binding to allow that.
  if (!user) throw new SignInFailure('account_removed', `the user bound to this identity (${identity.userId}) was deleted`);
  return user;
};

const refreshBoundUser = async (
  identity: ExternalIdentity,
  providerUsername: string,
  idTokenClaims: Record<string, unknown>,
): Promise<User> => {
  const user = await activeBoundUser(identity);
  await getRepo().externalIdentities.updateSnapshot(identity.issuer, identity.subject, providerUsername, idTokenClaims);
  return user;
};

// The provider account decides which Floway user signs in through its issuer
// and subject alone. A name that matches an existing user only ever leads to a
// different, numbered username.
export const signInProviderAccount = async (account: ProviderAccount, defaultGroupIds: readonly number[]): Promise<User> => {
  const { externalIdentities } = getRepo();
  const { issuer, subject, idTokenClaims } = account;
  const providerUsername = account.preferredUsername ?? subject;
  const existing = await externalIdentities.find(issuer, subject);
  if (existing) return await refreshBoundUser(existing, providerUsername, idTokenClaims);

  const base = baseUsername(account.preferredUsername);
  let email = account.email;
  for (let attempt = 1; attempt <= MAX_USERNAME_ATTEMPTS; attempt++) {
    const result = await externalIdentities.provisionUser({
      issuer,
      subject,
      providerUsername,
      idTokenClaims,
      username: numberedUsername(base, attempt),
      email,
      defaultKey: {
        id: crypto.randomUUID(),
        name: 'Default',
        key: generateApiKeyToken(),
        serverSecret: generateServerSecret(),
      },
      groupIds: defaultGroupIds,
      createdAt: new Date().toISOString(),
    });
    if (result === 'username-taken') continue;
    // Another active account already owns this email; drop the email rather
    // than blocking sign-in or linking accounts by email, and keep the same
    // username candidate.
    if (result === 'email-taken') {
      email = null;
      attempt--;
      continue;
    }
    if (result === 'group-missing') {
      throw new SignInFailure('misconfigured', `a default group (${defaultGroupIds.join(', ')}) was deleted`);
    }
    // 'identity-exists' means a concurrent first sign-in of the same account
    // won; both then continue with the one user it created.
    const identity = await externalIdentities.find(issuer, subject);
    if (!identity) throw new Error(`external identity is missing after provisioning reported ${result}`);
    return result === 'created'
      ? await activeBoundUser(identity)
      : await refreshBoundUser(identity, providerUsername, idTokenClaims);
  }
  throw new Error(`no free username within ${MAX_USERNAME_ATTEMPTS} attempts for a new external user`);
};
