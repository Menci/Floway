import { describe, expect, test } from 'vitest';

import { diffHostCompatTables } from '../src/compat-diff.ts';
import type { HostCompatTable } from '@floway-dev/gateway-plugins-shared';

describe('diffHostCompatTables', () => {
  test('reports epoch bumps, removed packages/symbols, signature changes, and additions', () => {
    const prev: HostCompatTable = {
      hostContractEpoch: 1,
      packages: {
        '@floway-dev/removed': { foo: '1111111111' },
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
        '@floway-dev/upstream': {
          keep: 'aaaaaaaaaa',
          changed: 'dddddddddd',
          addedSym: 'eeeeeeeeee',
        },
      },
    };

    expect(diffHostCompatTables(prev, next)).toEqual({
      epochChanged: { from: 1, to: 2 },
      removedPackages: ['@floway-dev/removed'],
      addedPackages: ['@floway-dev/added'],
      removedSymbols: [{ packageName: '@floway-dev/upstream', symbolName: 'dropped' }],
      changedSymbols: [{
        packageName: '@floway-dev/upstream',
        symbolName: 'changed',
        previousHash: 'bbbbbbbbbb',
        nextHash: 'dddddddddd',
      }],
      addedSymbols: [{ packageName: '@floway-dev/upstream', symbolName: 'addedSym' }],
      hasBreakingChanges: true,
      hasAnyChanges: true,
    });
  });

  test('reports non-breaking and clean diffs accurately', () => {
    const table: HostCompatTable = {
      hostContractEpoch: 1,
      packages: { zod: { z: '1234567890' } },
    };
    const same = diffHostCompatTables(table, table);
    expect(same.hasBreakingChanges).toBe(false);
    expect(same.hasAnyChanges).toBe(false);
  });
});
