import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test } from 'vitest';

import { applyMigrations } from '../src/migrate.ts';
import { createNodeSqliteDatabase } from '../src/node-sqlite-database.ts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const withTempDb = async (fn: (dbPath: string) => Promise<void>): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), 'node-sqlite-db-'));
  try {
    await fn(join(dir, 'test.db'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test('batch rolls back on mid-batch failure', () => withTempDb(async path => {
  const db = createNodeSqliteDatabase(path);
  await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)').run();
  await db.prepare('INSERT INTO t (id, name) VALUES (?, ?)').bind(1, 'a').run();

  await assertRejects(
    () => db.batch!([
      db.prepare('INSERT INTO t (id, name) VALUES (?, ?)').bind(2, 'b'),
      // Duplicate primary key — fails after the first succeeds.
      db.prepare('INSERT INTO t (id, name) VALUES (?, ?)').bind(1, 'dup'),
    ]),
  );

  const rows = await db.prepare('SELECT id FROM t ORDER BY id').all<{ id: number }>();
  // Only the pre-batch insert should remain — the in-batch INSERT(id=2) was rolled back.
  assertEquals(rows.results, [{ id: 1 }]);
}));

test('concurrent batch calls do not interleave transactions', () => withTempDb(async path => {
  // Regression: an `await` between BEGIN and COMMIT used to yield a microtask,
  // letting a second batch call's BEGIN run while the first transaction was
  // still open and trip "cannot start a transaction within a transaction".
  const db = createNodeSqliteDatabase(path);
  await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY)').run();

  await Promise.all([
    db.batch!([db.prepare('INSERT INTO t (id) VALUES (?)').bind(1)]),
    db.batch!([db.prepare('INSERT INTO t (id) VALUES (?)').bind(2)]),
  ]);

  const rows = await db.prepare('SELECT id FROM t ORDER BY id').all<{ id: number }>();
  assertEquals(rows.results, [{ id: 1 }, { id: 2 }]);
}));

test('concurrent first sign-ins of one external identity provision a single account', () => withTempDb(async path => {
  const db = createNodeSqliteDatabase(path);
  await applyMigrations(db);
  const repo = new SqlRepo(db);
  const group = await repo.groups.create('Members', 120);
  const provision = (attempt: number) => repo.externalIdentities.provisionUser({
    issuer: 'https://sso.example.com/',
    subject: 'alice-subject',
    providerUsername: 'alice@example.com',
    idTokenClaims: { iss: 'https://sso.example.com/', sub: 'alice-subject', preferred_username: 'alice@example.com' },
    username: `alice-${attempt}`,
    email: 'alice@example.com',
    defaultKey: { id: `key-${attempt}`, name: 'Default', key: `sk-test-${attempt}`, serverSecret: String(attempt).padStart(64, '0') },
    groupIds: [group.id],
    createdAt: '2026-12-28T00:00:00.000Z',
  });

  assertEquals(await Promise.all([provision(1), provision(2), provision(3)]), ['created', 'identity-exists', 'identity-exists']);
  const identities = await repo.externalIdentities.listAll();
  assertEquals(identities.length, 1);
  assertEquals((await repo.users.list()).map(user => user.username), ['admin', 'alice-1']);
  assertEquals((await repo.apiKeys.list()).map(key => key.id), ['key-1']);
  assertEquals(await repo.groups.listMemberIds(group.id), [identities[0]!.userId]);
}));
