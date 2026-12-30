import { describe, expect, test } from 'vitest';

import {
  diffHostCompatTables,
  formatHostCompatDiff,
  parseHostCompatTable,
} from '../../src/sdk/compat-diff.ts';
import type { HostCompatTable } from '@floway-dev/gateway-plugins-shared';

describe('compat-diff & parseHostCompatTable', () => {
  test('validates HostCompatTable runtime shape and rejects malformed tables', () => {
    const valid = parseHostCompatTable({
      hostContractEpoch: 1,
      packages: {
        zod: { z: '1234567890', '*': 'abcdef1234' },
      },
    });
    expect(valid).toEqual({
      hostContractEpoch: 1,
      packages: {
        zod: { z: '1234567890', '*': 'abcdef1234' },
      },
    });

    expect(() => parseHostCompatTable(null)).toThrow(/expected a JSON object/);
    expect(() => parseHostCompatTable({ hostContractEpoch: 0, packages: {} })).toThrow(/hostContractEpoch/);
    expect(() => parseHostCompatTable({ hostContractEpoch: 1, packages: [] })).toThrow(/packages/);
    expect(() => parseHostCompatTable({ hostContractEpoch: 1, packages: { zod: 'bad' } })).toThrow(/package entry/);
    expect(() => parseHostCompatTable({ hostContractEpoch: 1, packages: { zod: { z: 123 } } })).toThrow(/non-empty hash/);
  });

  test('reports epoch bumps, removed packages/symbols, signature changes, additions, and tier labels', () => {
    const prev: HostCompatTable = {
      hostContractEpoch: 1,
      packages: {
        '@floway-dev/removed': { foo: '1111111111' },
        '@floway-dev/http': { fetchOnStream: '1111111111' },
        '@floway-dev/upstream': {
          keep: 'aaaaaaaaaa',
          changed: 'bbbbbbbbbb',
          dropped: 'cccccccccc',
        },
      },
    };
    const next: HostCompatTable = {
      hostContractEpoch: 2,
      packages: {
        '@floway-dev/added': { bar: '2222222222' },
        '@floway-dev/http': { fetchOnStream: '9999999999' },
        '@floway-dev/upstream': {
          keep: 'aaaaaaaaaa',
          changed: 'dddddddddd',
          addedSym: 'eeeeeeeeee',
        },
      },
    };

    const diff = diffHostCompatTables(prev, next);
    expect(diff).toEqual({
      epochChanged: { from: 1, to: 2 },
      removedPackages: ['@floway-dev/removed'],
      addedPackages: ['@floway-dev/added'],
      removedSymbols: [{ packageName: '@floway-dev/upstream', symbolName: 'dropped' }],
      changedSymbols: [
        {
          packageName: '@floway-dev/http',
          symbolName: 'fetchOnStream',
          previousHash: '1111111111',
          nextHash: '9999999999',
        },
        {
          packageName: '@floway-dev/upstream',
          symbolName: 'changed',
          previousHash: 'bbbbbbbbbb',
          nextHash: 'dddddddddd',
        },
      ],
      addedSymbols: [{ packageName: '@floway-dev/upstream', symbolName: 'addedSym' }],
      hasAnyChanges: true,
    });

    const formatted = formatHostCompatDiff(diff);
    expect(formatted).toContain('[BREAKING] Host contract epoch changed: 1 -> 2');
    expect(formatted).toContain('[BREAKING] Removed host package: @floway-dev/removed');
    expect(formatted).toContain('[CHANGED]  [internal] Signature changed: @floway-dev/http#fetchOnStream');
    expect(formatted).toContain('[CHANGED]  [standard] Signature changed: @floway-dev/upstream#changed');
    expect(formatted).toContain('[ADDED]    [standard] Symbol: @floway-dev/upstream#addedSym');
  });

  test('reports clean diffs accurately', () => {
    const table: HostCompatTable = {
      hostContractEpoch: 1,
      packages: { zod: { z: '1234567890' } },
    };
    const same = diffHostCompatTables(table, table);
    expect(same.hasAnyChanges).toBe(false);
    expect(formatHostCompatDiff(same)).toContain('no symbol or contract changes');
  });
});
