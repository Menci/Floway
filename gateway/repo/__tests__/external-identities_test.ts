import { describe, expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { ExternalUserProvision, Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const ISSUER = 'https://sso.example.com/application/o/floway/';

const backends: ReadonlyArray<readonly [string, () => Promise<Repo>]> = [
  ['memory', () => Promise.resolve(new InMemoryRepo())],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
];

describe.each(backends)('ExternalIdentitiesRepo (%s)', (_label, makeRepo) => {
  const setup = async () => {
    const repo = await makeRepo();
    const group = await repo.groups.create('Members', 120);
    let keys = 0;
    const provision = (overrides: Partial<ExternalUserProvision> = {}): ExternalUserProvision => {
      keys += 1;
      return {
        issuer: ISSUER,
        subject: 'alice-subject',
        providerUsername: 'alice@example.com',
        username: 'alice',
        defaultKey: { id: `key-${keys}`, name: 'Default', key: `sk-test-${keys}`, serverSecret: String(keys).padStart(64, '0') },
        groupName: 'members',
        createdAt: '2026-12-28T00:00:00.000Z',
        ...overrides,
      };
    };
    const snapshot = async () => ({
      users: await repo.users.listIncludingDeleted(),
      identities: await repo.externalIdentities.listAll(),
      keys: await repo.apiKeys.listIncludingDeleted(),
      members: await repo.groups.listMemberIds(group.id),
    });
    return { repo, group, provision, snapshot };
  };

  test('provisions an ordinary passwordless user with one key and the default group', async () => {
    const { repo, group, provision } = await setup();
    expect(await repo.externalIdentities.provisionUser(provision())).toBe('created');

    const identity = await repo.externalIdentities.find(ISSUER, 'alice-subject');
    const user = await repo.users.getById(identity!.userId);
    expect(user).toEqual({ id: identity!.userId, username: 'alice', passwordHash: null, isAdmin: false, createdAt: '2026-12-28T00:00:00.000Z', deletedAt: null });
    expect(await repo.externalIdentities.getByUserId(user!.id)).toEqual(identity);
    expect(await repo.apiKeys.listByUserId(user!.id)).toEqual([{
      id: 'key-1', userId: user!.id, name: 'Default', key: 'sk-test-1', serverSecret: '1'.padStart(64, '0'),
      createdAt: '2026-12-28T00:00:00.000Z', enabled: true, upstreamIds: null, deletedAt: null, dumpRetentionSeconds: null,
    }]);
    expect(await repo.groups.listMemberIds(group.id)).toEqual([user!.id]);
  });

  test('concurrent first sign-ins of one identity leave one user, one key, and one membership', async () => {
    const { repo, provision, snapshot } = await setup();
    const results = await Promise.all([
      repo.externalIdentities.provisionUser(provision()),
      repo.externalIdentities.provisionUser(provision({ username: 'alice-2' })),
    ]);
    expect(results.toSorted()).toEqual(['created', 'identity-exists']);
    const { users, identities, keys, members } = await snapshot();
    expect(users.filter(user => user.username.startsWith('alice'))).toHaveLength(1);
    expect(identities).toHaveLength(1);
    expect(keys).toHaveLength(1);
    expect(members).toEqual([identities[0]!.userId]);
  });

  test.each([
    ['username-taken', { username: 'ALICE', subject: 'other-subject' }],
    ['group-missing', { groupName: 'Nobody', subject: 'other-subject', username: 'other' }],
    ['identity-exists', { username: 'other' }],
  ] as const)('reports %s without writing anything', async (expected, overrides) => {
    const { repo, provision, snapshot } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    const before = await snapshot();
    expect(await repo.externalIdentities.provisionUser(provision(overrides))).toBe(expected);
    expect(await snapshot()).toEqual(before);
  });

  test('a deleted default group is reported as missing', async () => {
    const { repo, group, provision, snapshot } = await setup();
    await repo.groups.softDelete(group.id);
    const before = await snapshot();
    expect(await repo.externalIdentities.provisionUser(provision())).toBe('group-missing');
    expect(await snapshot()).toEqual(before);
  });

  test('a binding outlives its soft-deleted user', async () => {
    const { repo, provision } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    const identity = (await repo.externalIdentities.find(ISSUER, 'alice-subject'))!;
    await repo.users.softDelete(identity.userId);
    expect(await repo.externalIdentities.find(ISSUER, 'alice-subject')).toEqual(identity);
    expect(await repo.externalIdentities.provisionUser(provision({ username: 'alice-again' }))).toBe('identity-exists');
  });

  test('releasing a deleted user lets the account become a new one', async () => {
    const { repo, provision } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    const { userId } = (await repo.externalIdentities.find(ISSUER, 'alice-subject'))!;
    expect(await repo.externalIdentities.releaseRemoved(userId)).toBe(false);
    expect(await repo.externalIdentities.find(ISSUER, 'alice-subject')).not.toBeNull();

    await repo.users.softDelete(userId);
    expect(await repo.externalIdentities.releaseRemoved(userId)).toBe(true);
    expect(await repo.externalIdentities.releaseRemoved(userId)).toBe(false);
    expect(await repo.externalIdentities.provisionUser(provision())).toBe('created');
    expect((await repo.externalIdentities.find(ISSUER, 'alice-subject'))!.userId).not.toBe(userId);
    expect((await repo.users.getById(userId))).toBeNull();
  });

  test('subjects are matched exactly and only within their issuer', async () => {
    const { repo, provision } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    expect(await repo.externalIdentities.find(ISSUER, 'ALICE-SUBJECT')).toBeNull();
    expect(await repo.externalIdentities.find('https://sso.example.com/', 'alice-subject')).toBeNull();
  });

  test('updating the provider username leaves the binding in place', async () => {
    const { repo, provision } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    const identity = (await repo.externalIdentities.find(ISSUER, 'alice-subject'))!;
    await repo.externalIdentities.updateProviderUsername(ISSUER, 'alice-subject', 'renamed@example.com');
    expect(await repo.externalIdentities.find(ISSUER, 'alice-subject')).toEqual({ ...identity, providerUsername: 'renamed@example.com' });
  });

  test('restore never re-points an existing binding to another user', async () => {
    const { repo, provision, snapshot } = await setup();
    await repo.externalIdentities.provisionUser(provision());
    const identity = (await repo.externalIdentities.find(ISSUER, 'alice-subject'))!;
    const before = await snapshot();
    const other = { id: 50, username: 'other', passwordHash: null, isAdmin: false, createdAt: '2026-12-28T00:00:00.000Z', deletedAt: null };
    await expect(repo.users.restore({ mode: 'merge', users: [other], externalIdentities: [{ ...identity, userId: other.id }] })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });
});
