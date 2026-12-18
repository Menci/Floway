import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  checkHostCompatFile,
  fingerprintModuleSourceForTesting,
  generateHostCompatTable,
  normalizeTypeSignatureForTesting,
  writeHostCompatFile,
} from '../src/repo/host-compat-gen.ts';
import {
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
} from '@floway-dev/gateway-plugins-shared';

describe('host-compat-gen', () => {
  test('generates deterministic runtime-only and full TS ABI fingerprints with identical namespace (*) hashes', () => {
    const runtimeFirst = generateHostCompatTable();
    const runtimeSecond = generateHostCompatTable({ includeTypeOnly: false });
    const fullTable = generateHostCompatTable({ includeTypeOnly: true });

    expect(runtimeFirst).toEqual(runtimeSecond);

    const allSpecifiers = new Set<string>([
      ...HOST_SERVER_MODULE_SPECIFIERS,
      ...HOST_WEB_MODULE_SPECIFIERS,
    ]);
    expect(Object.keys(runtimeFirst.packages).length).toBe(allSpecifiers.size);
    expect(Object.keys(fullTable.packages).length).toBe(allSpecifiers.size);

    for (const specifier of allSpecifiers) {
      const runtimeSymbols = runtimeFirst.packages[specifier];
      const fullSymbols = fullTable.packages[specifier];
      expect(runtimeSymbols, `missing runtime package ${specifier}`).toBeDefined();
      expect(fullSymbols, `missing full package ${specifier}`).toBeDefined();
      expect(runtimeSymbols!['*']).toMatch(/^[0-9a-f]{10}$/);
      expect(fullSymbols!['*']).toBe(runtimeSymbols!['*']);

      for (const [symbolName, hash] of Object.entries(runtimeSymbols!)) {
        expect(hash, `invalid hash for ${specifier}#${symbolName}`).toMatch(/^[0-9a-f]{10}$/);
        expect(fullSymbols![symbolName]).toBe(hash);
      }
    }

    // Pure TypeScript type/interface exports exist only in includeTypeOnly: true.
    expect(runtimeFirst.packages['@floway-dev/upstream']?.UpstreamModel).toBeUndefined();
    expect(fullTable.packages['@floway-dev/upstream']?.UpstreamModel).toMatch(/^[0-9a-f]{10}$/);

    expect(runtimeFirst.packages.react?.default).toMatch(/^[0-9a-f]{10}$/);
    expect(runtimeFirst.packages['react/jsx-runtime']?.jsx).toMatch(/^[0-9a-f]{10}$/);
    expect(runtimeFirst.packages.zod?.z).toMatch(/^[0-9a-f]{10}$/);
  }, 45_000);

  test('hashes call, construct, index, and class constructor signatures and excludes type-only exports by default', () => {
    const baseSource = [
      'export const answer = 42;',
      'export interface Callable { (x: string): number; }',
      'export interface Constructable { new (seed: string): { id: string }; }',
      'export interface Indexed { [key: string]: number; }',
      'export class Service { constructor(name: string) {} run(): void {} }',
    ].join('\n');

    const runtimeOnly = fingerprintModuleSourceForTesting(baseSource);
    const full = fingerprintModuleSourceForTesting(baseSource, { includeTypeOnly: true });

    expect(Object.keys(runtimeOnly).sort()).toEqual(['*', 'Service', 'answer']);
    expect(Object.keys(full).sort()).toEqual(['*', 'Callable', 'Constructable', 'Indexed', 'Service', 'answer']);
    expect(full['*']).toBe(runtimeOnly['*']);

    // Mutating call signature changes Callable hash without touching runtime `*`.
    const changedCall = fingerprintModuleSourceForTesting(
      baseSource.replace('(x: string): number', '(x: number): number'),
      { includeTypeOnly: true },
    );
    expect(changedCall.Callable).not.toBe(full.Callable);
    expect(changedCall['*']).toBe(full['*']);

    // Mutating construct signature changes Constructable hash.
    const changedConstruct = fingerprintModuleSourceForTesting(
      baseSource.replace('new (seed: string)', 'new (seed: number)'),
      { includeTypeOnly: true },
    );
    expect(changedConstruct.Constructable).not.toBe(full.Constructable);

    // Mutating index signature value type or readonly modifier changes Indexed hash.
    const changedIndexType = fingerprintModuleSourceForTesting(
      baseSource.replace('[key: string]: number', '[key: string]: string'),
      { includeTypeOnly: true },
    );
    expect(changedIndexType.Indexed).not.toBe(full.Indexed);

    const changedIndexReadonly = fingerprintModuleSourceForTesting(
      baseSource.replace('[key: string]: number', 'readonly [key: string]: number'),
      { includeTypeOnly: true },
    );
    expect(changedIndexReadonly.Indexed).not.toBe(full.Indexed);

    // Mutating class constructor signature changes both Service and runtime `*`.
    const changedCtor = fingerprintModuleSourceForTesting(
      baseSource.replace('constructor(name: string)', 'constructor(name: number)'),
    );
    expect(changedCtor.Service).not.toBe(runtimeOnly.Service);
    expect(changedCtor['*']).not.toBe(runtimeOnly['*']);
  }, 30_000);

  test('writeHostCompatFile and checkHostCompatFile separate write and drift verification cleanly', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'floway-host-compat-sync-'));
    try {
      const targetPath = join(tempDir, 'host-compat.generated.ts');

      const initialWrite = writeHostCompatFile({ outputPath: targetPath });
      expect(initialWrite.wrote).toBe(true);
      expect(initialWrite.packageCount).toBeGreaterThan(0);
      expect(initialWrite.symbolCount).toBeGreaterThan(0);

      const content = readFileSync(targetPath, 'utf8');
      expect(content).toContain('export const HOST_COMPAT_TABLE: HostCompatTable = {');

      const upToDateCheck = checkHostCompatFile({ outputPath: targetPath });
      expect(upToDateCheck.upToDate).toBe(true);
      expect(upToDateCheck.diffSummary).toBe('');
      expect(upToDateCheck.table).toEqual(initialWrite.table);

      const secondWrite = writeHostCompatFile({ outputPath: targetPath });
      expect(secondWrite.wrote).toBe(false);

      writeFileSync(targetPath, 'export const HOST_COMPAT_TABLE = { hostContractEpoch: 1, packages: {} };\n', 'utf8');
      const driftCheck = checkHostCompatFile({ outputPath: targetPath });
      expect(driftCheck.upToDate).toBe(false);
      expect(driftCheck.diffSummary).toContain('actual:');
      expect(driftCheck.diffSummary).toContain('expected:');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 45_000);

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
