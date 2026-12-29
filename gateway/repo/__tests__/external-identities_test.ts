import { expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { ExternalUserProvision } from '../src/types.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const ISSUER = 'https://sso.example.com/';
const ALICE_CLAIMS = { iss: ISSUER, sub: 'alice-subject', preferred_username: 'alice@example.com', email: 'alice@example.com' };
const ALICE: ExternalUserProvision = {
  issuer: ISSUER,
  subject: 'alice-subject',
  providerUsername: 'alice@example.com',
  idTokenClaims: ALICE_CLAIMS,
  username: 'alice',
  email: 'alice@example.com',
  defaultKey: { id: 'key-1', name: 'Default', key: 'sk-test-1', serverSecret: '1'.repeat(64) },
  groupIds: [1, 2],
  createdAt: '2026-12-28T00:00:00.000Z',
};
const OTHER_KEY = { id: 'key-2', name: 'Default', key: 'sk-test-2', serverSecret: '2'.repeat(64) };

const setup = async () => {
  const db = await createSqliteTestDb();
  const repo = new SqlRepo(db);
  const members = await repo.groups.create('Members', 120);
  const engineering = await repo.groups.create('Engineering', 210);
  expect(await repo.externalIdentities.provisionUser(ALICE)).toBe('created');
  const identity = (await repo.externalIdentities.find(ISSUER, ALICE.subject))!;
  const snapshot = async () => [
    await repo.users.listIncludingDeleted(),
    await repo.externalIdentities.listAll(),
    await repo.apiKeys.list(),
    await repo.groups.listMemberIds(members.id),
    await repo.groups.listMemberIds(engineering.id),
  ];
  return { db, repo, groups: [members, engineering] as const, identity, snapshot };
};

test('provisions a passwordless user with one key, default groups, and queryable ID token claims', async () => {
  const { db, repo, groups, identity } = await setup();
  expect(await repo.singleSignOn.get()).toMatchObject({ scopes: 'openid profile email', defaultGroupIds: [] });
  expect(await repo.users.getById(identity.userId)).toMatchObject({ username: 'alice', email: 'alice@example.com', passwordHash: null, isAdmin: false });
  expect(await repo.apiKeys.listByUserId(identity.userId)).toMatchObject([{ id: 'key-1', enabled: true }]);
  expect(await repo.groups.listMemberIds(groups[0].id)).toEqual([identity.userId]);
  expect(await repo.groups.listMemberIds(groups[1].id)).toEqual([identity.userId]);
  expect(identity.idTokenClaims).toEqual(ALICE_CLAIMS);
  const extracted = await db
    .prepare("SELECT json_extract(id_token_claims_json, '$.email') AS email FROM external_identities WHERE user_id = ?")
    .bind(identity.userId)
    .first<{ email: string }>();
  expect(extracted).toEqual({ email: 'alice@example.com' });

  const refreshedClaims = { ...ALICE_CLAIMS, preferred_username: 'alice-renamed', email: 'renamed@example.com' };
  await repo.externalIdentities.updateSnapshot(ISSUER, ALICE.subject, 'alice-renamed', refreshedClaims);
  expect(await repo.externalIdentities.find(ISSUER, ALICE.subject)).toMatchObject({
    providerUsername: 'alice-renamed',
    idTokenClaims: refreshedClaims,
  });
});

test('provisions a passwordless user with no default groups', async () => {
  const { repo } = await setup();
  expect(await repo.externalIdentities.provisionUser({
    ...ALICE,
    subject: 'bob-subject',
    username: 'bob',
    email: null,
    defaultKey: OTHER_KEY,
    groupIds: [],
  })).toBe('created');
  const bob = (await repo.externalIdentities.find(ISSUER, 'bob-subject'))!;
  expect(await repo.groups.listIdsByUserId(bob.userId)).toEqual([]);
});

test.each([
  ['username-taken', { username: 'ALICE', email: 'other@example.com', subject: 'other-subject' }],
  ['email-taken', { username: 'other', email: 'ALICE@example.com', subject: 'other-subject' }],
  ['group-missing', { groupIds: [1, 99], subject: 'other-subject', username: 'other', email: 'other@example.com' }],
  ['identity-exists', { username: 'other', email: 'other@example.com' }],
] as const)('reports %s without writing anything', async (expected, overrides) => {
  const { repo, snapshot } = await setup();
  const before = await snapshot();
  expect(await repo.externalIdentities.provisionUser({ ...ALICE, defaultKey: OTHER_KEY, ...overrides })).toBe(expected);
  expect(await snapshot()).toEqual(before);
});

test('only the binding of a deleted user is listed as removed and can be released', async () => {
  const { repo, identity } = await setup();
  expect(await repo.externalIdentities.releaseRemoved(identity.userId)).toBe(false);
  expect(await repo.externalIdentities.listRemovedUsers()).toEqual([]);
  await repo.users.softDelete(identity.userId);
  expect(await repo.externalIdentities.listRemovedUsers()).toEqual([{ id: identity.userId, username: 'alice', email: 'alice@example.com', providerUsername: 'alice@example.com', deletedAt: expect.any(String) }]);
  expect(await repo.externalIdentities.releaseRemoved(identity.userId)).toBe(true);
  expect(await repo.externalIdentities.provisionUser({ ...ALICE, defaultKey: OTHER_KEY })).toBe('created');
});

test('restore never re-points a binding to another user', async () => {
  const { repo, identity, snapshot } = await setup();
  const before = await snapshot();
  const other = { id: 50, username: 'other', email: null, passwordHash: null, isAdmin: false, createdAt: ALICE.createdAt, deletedAt: null };
  await expect(repo.users.restore({ mode: 'merge', users: [other], externalIdentities: [{ ...identity, userId: other.id }] })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});
