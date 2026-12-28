import { describe, expect, test } from 'vitest';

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

describe.each(backends)('SessionsRepo (%s)', (_label, makeRepo) => {

  test('getByIdAndTouch returns the session and bumps last_seen_at', async () => {
    const repo = await makeRepo();
    const session = await repo.sessions.create(1);
    await new Promise(resolve => setTimeout(resolve, 5));
    const touched = await repo.sessions.getByIdAndTouch(session.id);
    expect(touched).not.toBeNull();
    expect(touched!.id).toBe(session.id);
    expect(touched!.lastSeenAt > session.lastSeenAt).toBe(true);
  });

  test('a session keeps the end it was opened with, and only ended ones are swept', async () => {
    const repo = await makeRepo();
    const endless = await repo.sessions.create(1);
    const ended = await repo.sessions.create(1, '2026-06-01T00:00:00.000Z');
    const open = await repo.sessions.create(1, '2026-06-01T00:00:00.001Z');
    expect((await repo.sessions.getByIdAndTouch(endless.id))!.expiresAt).toBeNull();
    expect((await repo.sessions.getByIdAndTouch(open.id))!.expiresAt).toBe('2026-06-01T00:00:00.001Z');

    expect(await repo.sessions.deleteExpired('2026-06-01T00:00:00.000Z')).toBe(1);
    expect(await repo.sessions.getByIdAndTouch(ended.id)).toBeNull();
    expect(await repo.sessions.getByIdAndTouch(open.id)).not.toBeNull();
    expect(await repo.sessions.getByIdAndTouch(endless.id)).not.toBeNull();
  });

});
