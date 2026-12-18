import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import { BUILTIN_UPSTREAM_VENDORS, buildPluginArchive } from '../src/builder.ts';
import { checkPluginArchive } from '../src/checker.ts';
import { HOST_COMPAT_TABLE, type HostCompatTable } from '@floway-dev/gateway-plugins-shared';

describe('buildPluginArchive (--builtin) & checkPluginArchive', () => {
  test.each(BUILTIN_UPSTREAM_VENDORS)(
    'builds built-in upstream "%s" into a valid .flwplg archive passing offline check with 0 errors',
    async vendor => {
      const built = await buildPluginArchive({
        builtin: vendor,
        writeArchive: false,
      });

      expect(built.manifest.id).toBe(`floway.builtin.${vendor}`);
      expect(built.manifest.contributions.upstreams).toHaveLength(1);
      expect(built.manifest.contributions.upstreams![0]!.kind).toBe(vendor);
      expect(built.files).toEqual([
        'manifest.json',
        'server/index.mjs',
        'web/index.mjs',
        'web/locales/en.json',
        'web/locales/zh-Hans.json',
        'web/style.css',
      ]);

      const check = checkPluginArchive(built.archiveBytes);
      expect(check.errors).toEqual([]);
      expect(check.diagnostics).toEqual([]);
      expect(check.ok).toBe(true);
      expect(check.manifest).toEqual(built.manifest);

      const unzipped = unzipSync(built.archiveBytes);
      const serverCode = strFromU8(unzipped['server/index.mjs']!);
      const webCode = strFromU8(unzipped['web/index.mjs']!);
      const css = strFromU8(unzipped['web/style.css']!);
      const localeEn = JSON.parse(strFromU8(unzipped['web/locales/en.json']!)) as Record<string, unknown>;
      const localeZh = JSON.parse(strFromU8(unzipped['web/locales/zh-Hans.json']!)) as Record<string, unknown>;

      expect(serverCode).toContain('export default (__flowayImport) => {');
      expect(serverCode).toContain('return { setup };');
      expect(webCode).toContain('export default (__flowayImport) => {');
      expect(webCode).toContain('return { setup };');
      expect(css).not.toContain('*,::before,::after');
      expect(css).not.toContain('.font-mono{');
      expect(localeEn).toHaveProperty('kind');
      expect(localeZh).toHaveProperty('kind');

      if (vendor !== 'custom') {
        expect(webCode).toContain('data:image/svg+xml;base64,');
      }
    },
    30_000,
  );

  test('produces deterministic byte-for-byte identical archives across repeated builds', async () => {
    const first = await buildPluginArchive({ builtin: 'azure', writeArchive: false });
    const second = await buildPluginArchive({ builtin: 'azure', writeArchive: false });
    expect(Buffer.from(first.archiveBytes).equals(Buffer.from(second.archiveBytes))).toBe(true);
  });

  test('checkPluginArchive reports corrupted zips, missing files, residual imports, syntax/factory errors, signature drift, and missing symbols', async () => {
    const invalidZip = checkPluginArchive(new Uint8Array([1, 2, 3, 4]));
    expect(invalidZip.ok).toBe(false);
    expect(invalidZip.errors[0]).toContain('Invalid .flwplg ZIP archive');

    const built = await buildPluginArchive({ builtin: 'azure', writeArchive: false });
    const entries = unzipSync(built.archiveBytes);

    const { 'web/style.css': _removedCss, ...missingCssEntries } = entries;
    const missingCssCheck = checkPluginArchive(zipSync(missingCssEntries));
    expect(missingCssCheck.ok).toBe(false);
    expect(missingCssCheck.errors.some(e => e.includes('web/style.css'))).toBe(true);

    const tamperedServer = {
      ...entries,
      'server/index.mjs': strToU8('import fs from "node:fs"; export default () => fs;\n'),
    };
    const tamperedCheck = checkPluginArchive(zipSync(tamperedServer));
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'DISALLOWED_IMPORT',
          side: 'server',
          packageName: 'node:fs',
        }),
      ]),
    );

    const brokenSyntaxServer = {
      ...entries,
      'server/index.mjs': strToU8('export default ( => {\n'),
    };
    const brokenSyntaxCheck = checkPluginArchive(zipSync(brokenSyntaxServer));
    expect(brokenSyntaxCheck.ok).toBe(false);
    expect(brokenSyntaxCheck.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LOAD_THROW',
          side: 'server',
        }),
      ]),
    );

    const nonFactoryServer = {
      ...entries,
      'server/index.mjs': strToU8('export default 42;\n'),
    };
    const nonFactoryCheck = checkPluginArchive(zipSync(nonFactoryServer));
    expect(nonFactoryCheck.ok).toBe(false);
    expect(nonFactoryCheck.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LOAD_THROW',
          side: 'server',
        }),
      ]),
    );

    const driftedTable: HostCompatTable = {
      hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch,
      packages: {
        ...HOST_COMPAT_TABLE.packages,
        zod: {
          ...HOST_COMPAT_TABLE.packages.zod!,
          z: '0000000000',
        },
      },
    };
    const driftCheck = checkPluginArchive(built.archiveBytes, driftedTable);
    expect(driftCheck.ok).toBe(true);
    expect(driftCheck.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'warning',
        code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
        packageName: 'zod',
        symbolName: 'z',
      }),
    ]);

    const { z: _removedZ, ...zodWithoutZ } = HOST_COMPAT_TABLE.packages.zod!;
    const missingSymbolTable: HostCompatTable = {
      hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch,
      packages: {
        ...HOST_COMPAT_TABLE.packages,
        zod: zodWithoutZ,
      },
    };
    const missingSymbolCheck = checkPluginArchive(built.archiveBytes, missingSymbolTable);
    expect(missingSymbolCheck.ok).toBe(false);
    expect(missingSymbolCheck.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'MISSING_HOST_SYMBOL',
        packageName: 'zod',
        symbolName: 'z',
      }),
    ]);

    const nextEpochTable: HostCompatTable = {
      hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch + 1,
      packages: HOST_COMPAT_TABLE.packages,
    };
    const epochCheck = checkPluginArchive(built.archiveBytes, nextEpochTable);
    expect(epochCheck.ok).toBe(false);
    expect(epochCheck.diagnostics.some(d => d.code === 'CONTRACT_EPOCH_MISMATCH')).toBe(true);

    const crashingFactoryServer = {
      ...entries,
      'server/index.mjs': strToU8('export default () => { throw new Error("sval-factory-boom"); };\n'),
    };
    const svalCrashCheck = checkPluginArchive(zipSync(crashingFactoryServer));
    expect(svalCrashCheck.ok).toBe(false);
    expect(svalCrashCheck.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LOAD_THROW',
          side: 'server',
          detail: 'sval-factory-boom',
        }),
      ]),
    );

    const offlineFactorySkip = checkPluginArchive(
      zipSync(crashingFactoryServer),
      HOST_COMPAT_TABLE,
      { serverHostImport: null },
    );
    expect(offlineFactorySkip.ok).toBe(true);

    const topLevelThrowServer = {
      ...entries,
      'server/index.mjs': strToU8('throw new Error("sval-top-boom"); export default () => ({});\n'),
    };
    const offlineTopThrow = checkPluginArchive(
      zipSync(topLevelThrowServer),
      HOST_COMPAT_TABLE,
      { serverHostImport: null },
    );
    expect(offlineTopThrow.ok).toBe(false);
    expect(offlineTopThrow.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LOAD_THROW',
          side: 'server',
          detail: 'sval-top-boom',
        }),
      ]),
    );
  });
});
