import { expect, test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Passkey, PasskeyChallenge } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

const samplePasskey = (overrides: Partial<Passkey> = {}): Passkey => ({
  id: 'cred-1',
  userId: 1,
  name: 'MacBook Touch ID',
  publicKey: 'cHVibGljLWtleS0x',
  counter: 0,
  deviceType: 'multiDevice',
  backedUp: true,
  transports: ['internal', 'hybrid'],
  aaguid: 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd',
  createdAt: '2026-12-29T00:00:00.000Z',
  lastUsedAt: null,
  ...overrides,
});

const sampleChallenge = (overrides: Partial<PasskeyChallenge> = {}): PasskeyChallenge => ({
  id: 'chal-1',
  kind: 'authentication',
  userId: null,
  challenge: 'random-challenge',
  rpId: 'floway.example.com',
  origin: 'https://floway.example.com',
  expiresAt: '2026-12-29T00:05:00.000Z',
  createdAt: '2026-12-29T00:00:00.000Z',
  ...overrides,
});

test.each([
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
  ['memory', async () => new InMemoryRepo()],
] as const)('%s repo manages passkeys, atomic challenges, and site publicOrigin', async (_label, makeRepo) => {
  const repo = await makeRepo();

  expect(await repo.siteSettings.get()).toEqual({
    siteName: null,
    publicOrigin: null,
    offloadLargeRequestFields: null,
  });
  await repo.siteSettings.save({
    siteName: 'Floway',
    publicOrigin: 'https://floway.example.com',
    offloadLargeRequestFields: false,
  });
  expect(await repo.siteSettings.get()).toEqual({
    siteName: 'Floway',
    publicOrigin: 'https://floway.example.com',
    offloadLargeRequestFields: false,
  });

  const first = samplePasskey();
  const second = samplePasskey({ id: 'cred-2', name: 'YubiKey 5', deviceType: 'singleDevice', backedUp: false, transports: ['usb'], createdAt: '2026-12-29T00:01:00.000Z' });
  await repo.passkeys.insert(first);
  await repo.passkeys.insert(second);

  expect(await repo.passkeys.listByUserId(1)).toEqual([first, second]);
  expect(await repo.passkeys.countByUserIds([1, 2])).toEqual(new Map([[1, 2], [2, 0]]));
  expect(await repo.passkeys.getById('cred-1')).toEqual(first);

  expect(await repo.passkeys.rename('cred-1', 2, 'Wrong Owner')).toBeNull();
  expect(await repo.passkeys.rename('cred-1', 1, 'Work MacBook')).toMatchObject({ id: 'cred-1', name: 'Work MacBook' });

  await repo.passkeys.recordUse('cred-1', 4, true, '2026-12-29T01:00:00.000Z');
  expect(await repo.passkeys.getById('cred-1')).toMatchObject({ counter: 4, backedUp: true, lastUsedAt: '2026-12-29T01:00:00.000Z' });

  expect(await repo.passkeys.deleteByIdForUser('cred-2', 2)).toBe(false);
  expect(await repo.passkeys.deleteByIdForUser('cred-2', 1)).toBe(true);
  expect(await repo.passkeys.listByUserId(1)).toHaveLength(1);

  const authChallenge = sampleChallenge();
  const regChallenge = sampleChallenge({ id: 'chal-reg', kind: 'registration', userId: 1, expiresAt: '2026-12-29T00:01:00.000Z' });
  await repo.passkeyChallenges.create(authChallenge);
  await repo.passkeyChallenges.create(regChallenge);

  // Wrong kind does not consume.
  expect(await repo.passkeyChallenges.take('chal-1', 'registration', '2026-12-29T00:02:00.000Z')).toBeNull();
  // Valid take consumes atomically once.
  expect(await repo.passkeyChallenges.take('chal-1', 'authentication', '2026-12-29T00:02:00.000Z')).toEqual(authChallenge);
  expect(await repo.passkeyChallenges.take('chal-1', 'authentication', '2026-12-29T00:02:00.000Z')).toBeNull();
  // Expired take returns null and removes the stale row.
  expect(await repo.passkeyChallenges.take('chal-reg', 'registration', '2026-12-29T00:02:00.000Z')).toBeNull();

  await repo.passkeyChallenges.create(sampleChallenge({ id: 'chal-exp', expiresAt: '2026-12-29T00:00:30.000Z' }));
  await repo.passkeyChallenges.create(sampleChallenge({ id: 'chal-live', expiresAt: '2026-12-29T00:10:00.000Z' }));
  expect(await repo.passkeyChallenges.deleteExpired('2026-12-29T00:01:00.000Z')).toBe(1);
  expect(await repo.passkeyChallenges.take('chal-live', 'authentication', '2026-12-29T00:01:00.000Z')).not.toBeNull();
});

test('restoreUsers never re-points a passkey credential to another user', async () => {
  const repo = new SqlRepo(await createSqliteTestDb());
  const passkey = samplePasskey({ id: 'cred-owner-1', userId: 1 });
  await repo.passkeys.insert(passkey);

  const other = { id: 2, username: 'bob', email: null, passwordHash: null, isAdmin: false, createdAt: '2026-12-29T00:00:00.000Z', deletedAt: null };
  await expect(repo.restoreUsers({
    mode: 'merge',
    users: [other],
    externalIdentities: [],
    passkeys: [{ ...passkey, userId: other.id }],
  })).rejects.toThrow();

  expect(await repo.passkeys.getById('cred-owner-1')).toEqual(passkey);
});
