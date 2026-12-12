import { describe, expect, test } from 'vitest';

import { InMemoryRepo } from './memory.ts';
import { createSqliteTestDb } from './test-sqlite.ts';
import { SqlRepo } from '../../src/repo/sql.ts';

describe.each([
  ['memory', () => Promise.resolve(new InMemoryRepo())],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
] as const)('client settings repository (%s)', (_label, createRepo) => {
  test('reads empty overrides when absent, persists overrides, and deletes rows when cleared', async () => {
    const repo = await createRepo();
    expect(await repo.clientSettings.get('global', 'global')).toEqual({});
    expect(await repo.clientSettings.getEffectiveLayers(1, 'key-1')).toEqual({
      global: {},
      user: {},
      key: {},
    });

    await repo.clientSettings.save('global', 'global', {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
    });
    await repo.clientSettings.save('user', '1', {
      earlyStreamResponse: { mode: 'all', value: false },
    });
    await repo.clientSettings.save('key', 'key-1', {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } },
    });

    expect(await repo.clientSettings.getEffectiveLayers(1, 'key-1')).toEqual({
      global: { earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } } },
      user: { earlyStreamResponse: { mode: 'all', value: false } },
      key: { earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } } },
    });
    expect(await repo.clientSettings.listByScope('key', ['key-1', 'key-2'])).toEqual(new Map([
      ['key-1', { earlyStreamResponse: { mode: 'per-protocol', protocols: { anthropicMessages: true } } }],
    ]));

    // Clearing to an empty per-protocol map deletes the stored row.
    await repo.clientSettings.save('user', '1', {
      earlyStreamResponse: { mode: 'per-protocol', protocols: {} },
    });
    expect(await repo.clientSettings.get('user', '1')).toEqual({});
    expect((await repo.clientSettings.listAll()).map(row => `${row.scope}:${row.scopeId}`)).toEqual([
      'global:global',
      'key:key-1',
    ]);
  });
});
