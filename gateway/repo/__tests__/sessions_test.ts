import { afterEach, describe, expect, test, vi } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import type { Repo } from '../src/types.ts';
import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';

type RepoFactory = () => Promise<Repo>;

const makeMemoryRepo: RepoFactory = () => Promise.resolve(new InMemoryRepo());
const makeSqlRepo: RepoFactory = async () => new SqlRepo(await createSqliteTestDb());

const backends: ReadonlyArray<readonly [string, RepoFactory]> = [
  ['memory', makeMemoryRepo],
  ['sql', makeSqlRepo],
];

afterEach(() => { vi.useRealTimers(); });

describe.each(backends)('SessionsRepo (%s)', (_label, makeRepo) => {

  test('getByIdAndTouch returns the session and bumps last_seen_at', async () => {
    const repo = await makeRepo();
    const session = await repo.sessions.create(1, null);
    await new Promise(resolve => setTimeout(resolve, 5));
    const touched = await repo.sessions.getByIdAndTouch(session.id);
    expect(touched).not.toBeNull();
    expect(touched!.id).toBe(session.id);
    expect(touched!.lastSeenAt > session.lastSeenAt).toBe(true);
  });

  test('an ended session is not returned, and only ended ones are swept', async () => {
    const repo = await makeRepo();
    const now = '2026-06-01T00:00:00.000Z';
    vi.useFakeTimers({ now: new Date(now), toFake: ['Date'] });
    const [ended, open, endless] = [
      await repo.sessions.create(1, now),
      await repo.sessions.create(1, '2026-06-01T00:00:00.001Z'),
      await repo.sessions.create(1, null),
    ];
    const returned = async () => (await Promise.all([ended, open, endless].map(session => repo.sessions.getByIdAndTouch(session.id)))).map(session => session?.expiresAt);
    expect(await returned()).toEqual([undefined, '2026-06-01T00:00:00.001Z', null]);
    expect(await repo.sessions.deleteExpired(now)).toBe(1);
    expect(await returned()).toEqual([undefined, '2026-06-01T00:00:00.001Z', null]);
  });

});
