import { test } from 'vitest';

import { createSqliteTestDb, migrationSqlByFilename } from './test-sqlite.ts';
import { assertEquals } from '@floway-dev/test-utils';

// Migration filenames must start with a unique NNNN_ prefix so lexical order
// agrees with `wrangler d1 migrations apply`. These collisions predate the
// guard and are already applied in production, so renaming them would create
// new migration identities rather than repairing the old ones.
const KNOWN_DUPLICATE_PREFIXES: ReadonlySet<string> = new Set(['0011', '0025']);

test('every migration file has a unique numeric prefix', () => {
  const byPrefix = new Map<string, string[]>();
  for (const [filename] of migrationSqlByFilename) {
    const match = /^(\d{4})_/.exec(filename);
    assertEquals(match !== null, true, `migration filename must start with NNNN_: ${filename}`);
    const prefix = match![1];
    const bucket = byPrefix.get(prefix) ?? [];
    bucket.push(filename);
    byPrefix.set(prefix, bucket);
  }
  const collisions = [...byPrefix.entries()]
    .filter(([prefix, bucket]) => bucket.length > 1 && !KNOWN_DUPLICATE_PREFIXES.has(prefix))
    .map(([, bucket]) => bucket);
  assertEquals(collisions, [], `duplicate migration numbers: ${JSON.stringify(collisions)}`);
});

test('migration 0114 drops responses_upstream_links and its response-id index while preserving snapshot and prefix-state tables', async () => {
  const db = await createSqliteTestDb();
  const dropped = await db.prepare(
    `SELECT type, name FROM sqlite_master
     WHERE name IN ('responses_upstream_links', 'idx_upstream_responses_state_response')`,
  ).all<{ type: string; name: string }>();
  assertEquals(dropped.results, []);

  const kept = await db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name IN ('responses_snapshots', 'upstream_responses_state')
     ORDER BY name`,
  ).all<{ name: string }>();
  assertEquals(kept.results.map(row => row.name), ['responses_snapshots', 'upstream_responses_state']);
});
