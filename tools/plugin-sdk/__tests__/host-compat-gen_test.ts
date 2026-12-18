import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  generateHostCompatTable,
  normalizeTypeSignatureForTesting,
  syncHostCompatFile,
} from '../src/host-compat-gen.ts';
import {
  HOST_COMPAT_TABLE,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
} from '@floway-dev/gateway-plugins-shared';

describe('host-compat-gen', () => {
  test('generates deterministic 10-char hex ABI fingerprints for every whitelisted server and web specifier', () => {
    const first = generateHostCompatTable();
    const second = generateHostCompatTable();

    expect(first).toEqual(second);

    const allSpecifiers = new Set<string>([
      ...HOST_SERVER_MODULE_SPECIFIERS,
      ...HOST_WEB_MODULE_SPECIFIERS,
    ]);
    expect(Object.keys(first.packages).length).toBe(allSpecifiers.size);

    for (const specifier of allSpecifiers) {
      const symbols = first.packages[specifier];
      expect(symbols, `missing package ${specifier}`).toBeDefined();
      expect(symbols!['*']).toMatch(/^[0-9a-f]{10}$/);
      for (const [symbolName, hash] of Object.entries(symbols!)) {
        expect(hash, `invalid hash for ${specifier}#${symbolName}`).toMatch(/^[0-9a-f]{10}$/);
      }
    }

    expect(first.packages.react?.default).toMatch(/^[0-9a-f]{10}$/);
    expect(first.packages['react/jsx-runtime']?.jsx).toMatch(/^[0-9a-f]{10}$/);
    expect(first.packages.zod?.z).toMatch(/^[0-9a-f]{10}$/);
  }, 30_000);

  test('--check passes against the checked-in host-compat.generated.ts and detects drift cleanly', () => {
    const checkResult = syncHostCompatFile({ check: true });
    expect(checkResult.upToDate).toBe(true);
    expect(checkResult.wrote).toBe(false);
    expect(checkResult.diffSummary).toBe('');
    expect(checkResult.table).toEqual(HOST_COMPAT_TABLE);

    const tempDir = mkdtempSync(join(tmpdir(), 'floway-host-compat-check-'));
    try {
      const driftedPath = join(tempDir, 'host-compat.generated.ts');
      writeFileSync(driftedPath, 'export const HOST_COMPAT_TABLE = { hostContractEpoch: 1, packages: {} };\n', 'utf8');
      const driftResult = syncHostCompatFile({ check: true, outputPath: driftedPath });
      expect(driftResult.upToDate).toBe(false);
      expect(driftResult.wrote).toBe(false);
      expect(driftResult.diffSummary).toContain('actual:');
      expect(driftResult.diffSummary).toContain('expected:');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('normalizeTypeSignatureForTesting strips machine-specific roots, pnpm store segments, unique-symbol IDs, and extra whitespace', () => {
    const raw = '(\n  a: import("/Users/dev/repo/gateway/repo/src/types").Repo,\n'
      + '  b: import("/Users/dev/repo/node_modules/.pnpm/zod@4.6.7/node_modules/zod/index").ZodType,\n'
      + '  c: { __@browserUsable@32: never }\n) => void';
    const normalized = normalizeTypeSignatureForTesting(raw, '/Users/dev/repo');
    expect(normalized).toBe(
      '( a: import("<repo>/gateway/repo/src/types").Repo, b: import("node_modules/zod/index").ZodType, c: { __@browserUsable: never } ) => void',
    );
  });
});
