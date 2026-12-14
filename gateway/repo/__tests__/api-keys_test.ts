import { test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { ApiKey, Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';
import type { SqlBindValue, SqlDatabase, SqlPreparedStatement, SqlResult } from '@floway-dev/platform';
import { assertEquals } from '@floway-dev/test-utils';

const REPO_BACKENDS: Array<readonly [string, () => Promise<Repo>]> = [
  ['memory', async () => new InMemoryRepo()],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
];

const baseKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_dump',
  userId: 1,
  name: 'Dump key',
  key: 'raw_dump_key',
  serverSecret: '00'.repeat(32),
  createdAt: '2026-06-19T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
  ...overrides,
});

// Both production SQLite adapters reject JavaScript booleans at bind time.
// sql.js accepts them, so this wrapper keeps the repository test honest about
// the scalar contract shared by node:sqlite and Cloudflare D1.
class ScalarOnlyPreparedStatement implements SqlPreparedStatement {
  constructor(private readonly inner: SqlPreparedStatement) {}

  bind(...values: SqlBindValue[]): SqlPreparedStatement {
    if (values.some(value => typeof value === 'boolean')) {
      throw new TypeError('JavaScript booleans are not SQLite-bindable values');
    }
    return new ScalarOnlyPreparedStatement(this.inner.bind(...values));
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    return this.inner.first<T>();
  }

  all<T = Record<string, unknown>>(): Promise<SqlResult<T>> {
    return this.inner.all<T>();
  }

  run(): Promise<SqlResult> {
    return this.inner.run();
  }
}

class ScalarOnlySqlDatabase implements SqlDatabase {
  constructor(private readonly inner: SqlDatabase) {}

  prepare(query: string): SqlPreparedStatement {
    return new ScalarOnlyPreparedStatement(this.inner.prepare(query));
  }

  exec(sql: string): Promise<unknown> {
    return this.inner.exec(sql);
  }
}

for (const [backend, makeRepo] of REPO_BACKENDS) {
  test(`[${backend}] api keys preserve empty upstream restrictions across save and update`, async () => {
    const repo = await makeRepo();
    await repo.apiKeys.save(baseKey({ upstreamIds: [] }));
    assertEquals((await repo.apiKeys.findByRawKey('raw_dump_key'))?.upstreamIds, []);

    await repo.apiKeys.update('key_dump', { upstreamIds: null });
    assertEquals((await repo.apiKeys.getById('key_dump'))?.upstreamIds, null);

    await repo.apiKeys.update('key_dump', { upstreamIds: [] });
    assertEquals((await repo.apiKeys.getById('key_dump'))?.upstreamIds, []);
  });

  test(`[${backend}] api key listings sort by name across active, deleted, and per-user queries`, async () => {
    const repo = await makeRepo();
    const seeded: ApiKey[] = [
      baseKey({ id: 'k-z', userId: 1, name: 'Zulu', key: 'raw-z', serverSecret: '11'.repeat(32), createdAt: '2026-01-01T00:00:00.000Z' }),
      baseKey({ id: 'k-10', userId: 1, name: 'key-10', key: 'raw-10', serverSecret: '22'.repeat(32), createdAt: '2026-01-02T00:00:00.000Z' }),
      baseKey({ id: 'k-2', userId: 1, name: 'Key-2', key: 'raw-2', serverSecret: '33'.repeat(32), createdAt: '2026-01-03T00:00:00.000Z' }),
      baseKey({ id: 'k-del', userId: 1, name: 'beta', key: 'raw-del', serverSecret: '44'.repeat(32), createdAt: '2026-01-04T00:00:00.000Z', deletedAt: '2026-01-05T00:00:00.000Z' }),
      baseKey({ id: 'k-dup-b', userId: 1, name: 'Alpha', key: 'raw-dup-b', serverSecret: '55'.repeat(32), createdAt: '2026-01-06T00:00:00.000Z' }),
      baseKey({ id: 'k-dup-a', userId: 1, name: 'Alpha', key: 'raw-dup-a', serverSecret: '66'.repeat(32), createdAt: '2026-01-07T00:00:00.000Z' }),
      baseKey({ id: 'k-other', userId: 2, name: 'Charlie', key: 'raw-other', serverSecret: '77'.repeat(32), createdAt: '2026-01-08T00:00:00.000Z' }),
    ];
    for (const key of seeded) await repo.apiKeys.save(key);

    assertEquals((await repo.apiKeys.list()).map(k => k.id), ['k-dup-a', 'k-dup-b', 'k-other', 'k-2', 'k-10', 'k-z']);
    assertEquals((await repo.apiKeys.listIncludingDeleted()).map(k => k.id), ['k-dup-a', 'k-dup-b', 'k-del', 'k-other', 'k-2', 'k-10', 'k-z']);
    assertEquals((await repo.apiKeys.listByUserId(1)).map(k => k.id), ['k-dup-a', 'k-dup-b', 'k-2', 'k-10', 'k-z']);
    assertEquals((await repo.apiKeys.listByUserIdIncludingDeleted(1)).map(k => k.id), ['k-dup-a', 'k-dup-b', 'k-del', 'k-2', 'k-10', 'k-z']);

    await repo.apiKeys.update('k-z', { name: 'aardvark' });
    assertEquals((await repo.apiKeys.listByUserId(1)).map(k => k.id), ['k-z', 'k-dup-a', 'k-dup-b', 'k-2', 'k-10']);
  });
}

test('[sql] targeted API key updates use SQLite-bindable scalar values', async () => {
  const repo = new SqlRepo(new ScalarOnlySqlDatabase(await createSqliteTestDb()));
  await repo.apiKeys.save(baseKey());

  const updated = await repo.apiKeys.update('key_dump', {
    name: 'Updated key',
    key: 'updated_raw_key',
    enabled: false,
    upstreamIds: ['upstream-a'],
    dumpRetentionSeconds: 3600,
  });

  assertEquals(updated?.name, 'Updated key');
  assertEquals(updated?.key, 'updated_raw_key');
  assertEquals(updated?.enabled, false);
  assertEquals(updated?.upstreamIds, ['upstream-a']);
  assertEquals(updated?.dumpRetentionSeconds, 3600);
});
