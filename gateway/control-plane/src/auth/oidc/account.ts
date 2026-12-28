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

const boundUser = async (identity: ExternalIdentity, providerUsername: string): Promise<User> => {
  const repo = getRepo();
  const user = await repo.users.getById(identity.userId);
  // The binding outlives a deleted user on purpose. Provisioning a replacement
  // here would let someone an administrator removed back in; an administrator
  // releases the binding to allow that.
  if (!user) throw new SignInFailure('account_removed', `the user bound to this identity (${identity.userId}) was deleted`);
  if (identity.providerUsername !== providerUsername) {
    await repo.externalIdentities.updateProviderUsername(identity.issuer, identity.subject, providerUsername);
  }
  return user;
};

// The provider account decides which Floway user signs in through its issuer
// and subject alone. A name that matches an existing user only ever leads to a
// different, numbered username.
export const signInProviderAccount = async (account: ProviderAccount, defaultGroup: string): Promise<User> => {
  const { externalIdentities } = getRepo();
  const { issuer, subject } = account;
  const providerUsername = account.preferredUsername ?? subject;
  const existing = await externalIdentities.find(issuer, subject);
  if (existing) return await boundUser(existing, providerUsername);

  const base = baseUsername(account.preferredUsername);
  for (let attempt = 1; attempt <= MAX_USERNAME_ATTEMPTS; attempt++) {
    const result = await externalIdentities.provisionUser({
      issuer,
      subject,
      providerUsername,
      username: numberedUsername(base, attempt),
      defaultKey: {
        id: crypto.randomUUID(),
        name: 'Default',
        key: generateApiKeyToken(),
        serverSecret: generateServerSecret(),
      },
      groupName: defaultGroup,
      createdAt: new Date().toISOString(),
    });
    if (result === 'username-taken') continue;
    if (result === 'group-missing') {
      throw new SignInFailure('misconfigured', `OIDC_DEFAULT_GROUP names ${JSON.stringify(defaultGroup)}, which is not a group`);
    }
    // 'identity-exists' means a concurrent first sign-in of the same account
    // won; both then continue with the one user it created.
    const identity = await externalIdentities.find(issuer, subject);
    if (!identity) throw new Error(`external identity is missing after provisioning reported ${result}`);
    return await boundUser(identity, providerUsername);
  }
  throw new Error(`no free username within ${MAX_USERNAME_ATTEMPTS} attempts for a new external user`);
};
