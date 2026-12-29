import { expect, test } from 'vitest';

import type { ControlPlaneUserDirectory } from '../../../src/api/types';
import { indexUserDirectory } from '../../../src/components/users/directory';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';

const directory: ControlPlaneUserDirectory = {
  users: [
    { id: 1, username: 'alice', email: null, isAdmin: true, externalIdentity: null, passkeyCount: 0, createdAt: '2026-01-01T00:00:00Z', preferences: { ...defaultUserPreferences } },
    { id: 2, username: 'bob', email: null, isAdmin: false, externalIdentity: null, passkeyCount: 0, createdAt: '2026-01-02T00:00:00Z', preferences: { ...defaultUserPreferences } },
  ],
  groups: [
    { id: 1, name: 'Platform', hue: 210, createdAt: '2026-01-01T00:00:00Z', deletedAt: null },
    { id: 2, name: 'Empty', hue: 120, createdAt: '2026-01-01T00:00:00Z', deletedAt: null },
  ],
  memberships: [{ groupId: 1, userId: 1, createdAt: '2026-02-01T12:00:00Z' }],
  removedExternalUsers: [],
};

test('derives both membership directions and picker counts from one relation list', () => {
  const index = indexUserDirectory(directory);
  expect(index.groupsByUser.get(1)).toEqual([directory.groups[0]]);
  expect(index.groupsByUser.get(1)![0]).toBe(directory.groups[0]);
  expect(index.membersByGroup.get(1)).toEqual([{ user: directory.users[0], createdAt: directory.memberships[0]!.createdAt }]);
  expect(index.membersByGroup.get(1)![0]!.user).toBe(directory.users[0]);
  expect(index.groupOptions).toEqual([
    { id: 1, name: 'Platform', hue: 210, memberCount: 1 },
    { id: 2, name: 'Empty', hue: 120, memberCount: 0 },
  ]);
});
