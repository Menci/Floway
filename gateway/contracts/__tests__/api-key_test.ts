import { describe, expect, test } from 'vitest';

import {
  compareApiKeyNames,
  compareApiKeysByName,
  sortApiKeyIdsByName,
  sortApiKeysByName,
} from '../src/api-key.ts';

describe('API key name ordering', () => {
  test('orders names case-insensitively with natural numeric collation and deterministic tie-breakers', () => {
    const input = [
      { id: 'id-1', name: 'Work' },
      { id: 'id-2', name: 'key-10' },
      { id: 'id-3', name: 'Codex' },
      { id: 'id-4', name: 'claude-code' },
      { id: 'id-5', name: 'key-2' },
      { id: 'id-6', name: 'Apple' },
      { id: 'id-7', name: 'apple' },
      { id: 'id-8', name: 'key-1' },
      { id: 'id-9', name: 'key-01' },
      { id: 'id-b', name: 'Shared' },
      { id: 'id-a', name: 'Shared' },
    ];
    const snapshot = [...input];

    const sorted = sortApiKeysByName(input);

    expect(input).toEqual(snapshot);
    expect(sorted.map(key => `${key.name}:${key.id}`)).toEqual([
      'apple:id-7',
      'Apple:id-6',
      'claude-code:id-4',
      'Codex:id-3',
      'key-01:id-9',
      'key-1:id-8',
      'key-2:id-5',
      'key-10:id-2',
      'Shared:id-a',
      'Shared:id-b',
      'Work:id-1',
    ]);
    expect(compareApiKeyNames('key-2', 'key-10')).toBeLessThan(0);
    expect(compareApiKeysByName({ id: 'b', name: 'Same' }, { id: 'a', name: 'Same' })).toBeGreaterThan(0);
  });

  test('orders key ids by mapped name and falls back to raw id when unmapped', () => {
    const names = new Map([
      ['id-z', 'Alpha'],
      ['id-a', 'Zulu'],
      ['id-m', 'beta-2'],
      ['id-n', 'beta-10'],
    ]);

    expect(sortApiKeyIdsByName(['id-a', 'id-n', 'id-z', 'id-m', 'gamma-raw'], names)).toEqual([
      'id-z',
      'id-m',
      'id-n',
      'gamma-raw',
      'id-a',
    ]);
  });
});
