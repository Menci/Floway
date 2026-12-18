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
      expect(serverCode).toContain('return { default:');
      expect(webCode).toContain('export default (__flowayImport) => {');
      expect(webCode).toContain('return { default:');
      // Scoped UnoCSS must never emit preflight resets or blocked font-mono utilities.
      expect(css).not.toContain('*,::before,::after');
      expect(css).not.toContain('.font-mono{');
      // Locale JSONs are unwrapped vendor dictionaries matching upstreamVendors.<kind>.
      expect(localeEn).toHaveProperty('kind');
      expect(localeZh).toHaveProperty('kind');

      // Every non-custom vendor ships an SVG icon that must be inlined as a base64 data URI.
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

  test('checkPluginArchive reports corrupted zips, missing files, residual imports, signature drift, and missing symbols', async () => {
    const invalidZip = checkPluginArchive(new Uint8Array([1, 2, 3, 4]));
    expect(invalidZip.ok).toBe(false);
    expect(invalidZip.errors[0]).toContain('Invalid .flwplg ZIP archive');

    const built = await buildPluginArchive({ builtin: 'azure', writeArchive: false });
    const entries = unzipSync(built.archiveBytes);

    // 1. Missing declared file
    const { 'web/style.css': _removedCss, ...missingCssEntries } = entries;
    const missingCssCheck = checkPluginArchive(zipSync(missingCssEntries));
    expect(missingCssCheck.ok).toBe(false);
    expect(missingCssCheck.errors.some(e => e.includes('web/style.css'))).toBe(true);

    // 2. Residual import injected into server bundle
    const tamperedServer = {
      ...entries,
      'server/index.mjs': strToU8('import fs from "node:fs"; export default () => fs;\n'),
    };
    const tamperedCheck = checkPluginArchive(zipSync(tamperedServer));
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.diagnostics.some(d => d.code === 'DISALLOWED_IMPORT' && d.side === 'server')).toBe(true);

    // 3. Host symbol signature drift -> warning only (ok remains true)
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

    // 4. Missing host symbol -> error (ok becomes false)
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

    // 5. Host contract epoch mismatch -> error
    const nextEpochTable: HostCompatTable = {
      hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch + 1,
      packages: HOST_COMPAT_TABLE.packages,
    };
    const epochCheck = checkPluginArchive(built.archiveBytes, nextEpochTable);
    expect(epochCheck.ok).toBe(false);
    expect(epochCheck.diagnostics.some(d => d.code === 'CONTRACT_EPOCH_MISMATCH')).toBe(true);
  });
});
