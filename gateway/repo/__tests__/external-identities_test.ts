import { expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { ExternalUserProvision } from '../src/types.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const ISSUER = 'https://sso.example.com/';
const ALICE: ExternalUserProvision = {
  issuer: ISSUER,
  subject: 'alice-subject',
  providerUsername: 'alice@example.com',
  username: 'alice',
  defaultKey: { id: 'key-1', name: 'Default', key: 'sk-test-1', serverSecret: '1'.repeat(64) },
  groupName: 'members',
  createdAt: '2026-12-28T00:00:00.000Z',
};
const OTHER_KEY = { id: 'key-2', name: 'Default', key: 'sk-test-2', serverSecret: '2'.repeat(64) };

const setup = async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  const group = await repo.groups.create('Members', 120);
  expect(await repo.externalIdentities.provisionUser(ALICE)).toBe('created');
  const identity = (await repo.externalIdentities.find(ISSUER, ALICE.subject))!;
  const snapshot = async () => [await repo.users.listIncludingDeleted(), await repo.externalIdentities.listAll(), await repo.apiKeys.list(), await repo.groups.listMemberIds(group.id)];
  return { repo, group, identity, snapshot };
};

test('provisions a passwordless user with one key and the default group', async () => {
  const { repo, group, identity } = await setup();
  expect(await repo.users.getById(identity.userId)).toMatchObject({ username: 'alice', passwordHash: null, isAdmin: false });
  expect(await repo.apiKeys.listByUserId(identity.userId)).toMatchObject([{ id: 'key-1', enabled: true }]);
  expect(await repo.groups.listMemberIds(group.id)).toEqual([identity.userId]);
});

test.each([
  ['username-taken', { username: 'ALICE', subject: 'other-subject' }],
  ['group-missing', { groupName: 'Nobody', subject: 'other-subject', username: 'other' }],
  ['identity-exists', { username: 'other' }],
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
  expect(await repo.externalIdentities.listRemovedUsers()).toEqual([{ id: identity.userId, username: 'alice', providerUsername: 'alice@example.com', deletedAt: expect.any(String) }]);
  expect(await repo.externalIdentities.releaseRemoved(identity.userId)).toBe(true);
  expect(await repo.externalIdentities.provisionUser({ ...ALICE, defaultKey: OTHER_KEY })).toBe('created');
});

test('restore never re-points a binding to another user', async () => {
  const { repo, identity, snapshot } = await setup();
  const before = await snapshot();
  const other = { id: 50, username: 'other', passwordHash: null, isAdmin: false, createdAt: ALICE.createdAt, deletedAt: null };
  await expect(repo.users.restore({ mode: 'merge', users: [other], externalIdentities: [{ ...identity, userId: other.id }] })).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
});
