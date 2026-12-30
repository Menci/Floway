import { beforeEach, expect, test } from 'vitest';

import { checkMany } from '../../src/access-control/check.ts';
import type { AccessRequirement, AccessTarget } from '@floway-dev/gateway-access-control';
import { initRepo } from '@floway-dev/gateway-repo';
import type { User } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';

const subject: User = {
  id: 2,
  username: 'alice',
  email: null,
  passwordHash: null,
  isAdmin: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

let repo: InMemoryRepo;

const check = async (subject: User, target: AccessTarget, requirement: AccessRequirement): Promise<boolean> =>
  (await checkMany(subject, [{ target, requirement }]))[0]!;

beforeEach(() => {
  repo = new InMemoryRepo();
  initRepo(repo);
});

test('a Group scope expands to its current members for User.ViewStats', async () => {
  const targetGroup = await repo.groups.create('team', 120);
  await repo.groups.replaceMembers(targetGroup.id, [7]);
  await repo.accessRecords.save({
    principal: { kind: 'user', id: subject.id },
    scope: { kind: 'group', groupId: targetGroup.id },
    sortOrder: 0,
    values: { 'User.ViewStats': true },
  });

  expect(await check(subject, { kind: 'user', userId: 7 }, { permission: 'User.ViewStats' })).toBe(true);
  expect(await check(subject, { kind: 'user', userId: 8 }, { permission: 'User.ViewStats' })).toBe(false);
});

test('a user may always view their own stats without an ACL record', async () => {
  expect(await check(subject, { kind: 'user', userId: subject.id }, { permission: 'User.ViewStats' })).toBe(true);
  expect(await check(subject, { kind: 'user', userId: subject.id + 1 }, { permission: 'User.ViewStats' })).toBe(false);
});

test('Upstream.Edit levels compare against the requested minimum', async () => {
  await repo.accessRecords.save({
    principal: { kind: 'user', id: subject.id },
    scope: { kind: 'upstream', upstreamId: 'up_a' },
    sortOrder: 0,
    values: { 'Upstream.Edit': 'models' },
  });

  expect(await check(subject, { kind: 'upstream', upstreamId: 'up_a' }, { permission: 'Upstream.Edit', level: 'models' })).toBe(true);
  expect(await check(subject, { kind: 'upstream', upstreamId: 'up_a' }, { permission: 'Upstream.Edit', level: 'full' })).toBe(false);
});

test('invalid target and permission combinations throw even for admins', async () => {
  await expect(check({ ...subject, isAdmin: true }, { kind: 'user', userId: 7 }, { permission: 'Model.Use' })).rejects.toThrow();
});

test('a nonmatching exact model rule does not override an ancestor grant', async () => {
  await repo.accessRecords.save({
    principal: { kind: 'user', id: subject.id },
    scope: { kind: 'upstreams' },
    sortOrder: 0,
    values: { 'Model.Use': true },
  });
  await repo.accessRecords.save({
    principal: { kind: 'user', id: subject.id },
    scope: { kind: 'upstreamModel', upstreamId: 'up_a', model: { kind: 'exact', value: 'gpt-4' } },
    sortOrder: 0,
    values: { 'Model.Use': false },
  });
  expect(await checkMany(subject, [
    { target: { kind: 'upstreamModel', upstreamId: 'up_a', model: { kind: 'exact', value: 'gpt-5' } }, requirement: { permission: 'Model.Use' } },
  ])).toEqual([true]);
});
