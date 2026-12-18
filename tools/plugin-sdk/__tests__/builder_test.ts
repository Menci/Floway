import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
} from '../src/repo/builtin-builder.ts';
import { buildPluginArchive } from '../src/sdk/builder.ts';
import { checkPluginArchive } from '../src/sdk/checker.ts';
import {
  createHostImport,
  HOST_COMPAT_TABLE,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

const SDK_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TSX_BIN = join(SDK_ROOT, 'node_modules/.bin/tsx');
const REPO_CLI = join(SDK_ROOT, 'src/repo/cli.ts');

const discoveredVendors = discoverBuiltinUpstreamVendors();

describe('buildBuiltinPluginArchive & checkPluginArchive', () => {
  test('dynamically discovers all built-in upstreams under upstreams/* excluding core', () => {
    expect(discoveredVendors.length).toBeGreaterThanOrEqual(8);
    expect(discoveredVendors).not.toContain('core');
    expect(discoveredVendors).toEqual([...discoveredVendors].sort());
    expect(discoveredVendors).toEqual(expect.arrayContaining([
      'azure',
      'chatgpt',
      'claude-code',
      'copilot',
      'custom',
      'kimi-code',
      'ollama',
      'vertex',
    ]));
  });

  test.each(discoveredVendors)(
    'builds built-in upstream "%s" into a valid .flwplg archive passing offline check with 0 errors',
    async vendor => {
      const built = await buildBuiltinPluginArchive(vendor, { writeArchive: false });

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

      const check = await checkPluginArchive(built.archiveBytes);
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

  test('produces deterministic byte-for-byte identical archives across repeated builds and across timezones', async () => {
    const first = await buildBuiltinPluginArchive('azure', { writeArchive: false });
    const second = await buildBuiltinPluginArchive('azure', { writeArchive: false });
    expect(Buffer.from(first.archiveBytes).equals(Buffer.from(second.archiveBytes))).toBe(true);

    const tempRoot = mkdtempSync(join(tmpdir(), 'floway-tz-determinism-'));
    try {
      const utcDir = join(tempRoot, 'utc');
      const laDir = join(tempRoot, 'la');
      execFileSync(TSX_BIN, [REPO_CLI, 'build', '--builtin', 'azure', '--out', utcDir], {
        env: { ...process.env, TZ: 'UTC' },
      });
      execFileSync(TSX_BIN, [REPO_CLI, 'build', '--builtin', 'azure', '--out', laDir], {
        env: { ...process.env, TZ: 'America/Los_Angeles' },
      });

      const utcFiles = readdirSync(utcDir);
      const laFiles = readdirSync(laDir);
      expect(utcFiles).toEqual(laFiles);
      expect(utcFiles).toHaveLength(1);

      const utcBytes = unzipSync(first.archiveBytes);
      expect(Object.keys(utcBytes).length).toBeGreaterThan(0);

      const fs = await import('node:fs');
      const utcRaw = fs.readFileSync(join(utcDir, utcFiles[0]!));
      const laRaw = fs.readFileSync(join(laDir, laFiles[0]!));
      expect(utcRaw.equals(laRaw)).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test('omits empty web/style.css, sanitizes archive version, and cleans stale archives on version bump', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-builder-features-'));
    try {
      mkdirSync(join(root, 'src/web'), { recursive: true });
      writeFileSync(
        join(root, 'src/web/index.tsx'),
        'export const setup = () => {};\n',
        'utf8',
      );

      const writeConfig = (version: string) => {
        writeFileSync(
          join(root, 'floway.plugin.ts'),
          [
            "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
            'export default defineFlowayPlugin({',
            "  id: 'acme.minimal',",
            "  name: 'Acme Minimal',",
            `  version: ${JSON.stringify(version)},`,
            '  contributions: {},',
            "  web: { entry: './src/web/index.tsx' },",
            '});',
            '',
          ].join('\n'),
          'utf8',
        );
      };

      const outDir = join(root, 'dist');
      writeConfig('0.1.0+meta/1');
      const v1 = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        outDir,
      });

      expect(v1.archivePath).toBe(join(outDir, 'acme.minimal-0.1.0_meta_1.flwplg'));
      expect(existsSync(v1.archivePath)).toBe(true);
      expect(v1.files).toEqual(['manifest.json', 'web/index.mjs']);
      expect(v1.manifest.web?.styles).toBeUndefined();

      const checkedV1 = await checkPluginArchive(v1.archiveBytes);
      expect(checkedV1.ok).toBe(true);
      expect(checkedV1.errors).toEqual([]);

      writeConfig('0.2.0');
      const v2 = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        outDir,
      });

      expect(v2.archivePath).toBe(join(outDir, 'acme.minimal-0.2.0.flwplg'));
      expect(existsSync(v2.archivePath)).toBe(true);
      expect(existsSync(v1.archivePath)).toBe(false);
      expect(readdirSync(outDir)).toEqual(['acme.minimal-0.2.0.flwplg']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('checkPluginArchive reports corrupted zips, missing files, residual imports, syntax errors, signature drift, missing symbols, and runtime smoke checks', async () => {
    const invalidZip = await checkPluginArchive(new Uint8Array([1, 2, 3, 4]));
    expect(invalidZip.ok).toBe(false);
    expect(invalidZip.errors[0]).toContain('Invalid plugin ZIP archive');

    const built = await buildBuiltinPluginArchive('azure', { writeArchive: false });
    const entries = unzipSync(built.archiveBytes);

    const { 'web/style.css': _removedCss, ...missingCssEntries } = entries;
    const missingCssCheck = await checkPluginArchive(zipSync(missingCssEntries));
    expect(missingCssCheck.ok).toBe(false);
    expect(missingCssCheck.errors.some(e => e.includes('web/style.css'))).toBe(true);

    const tamperedServer = {
      ...entries,
      'server/index.mjs': strToU8('import fs from "node:fs"; export default () => fs;\n'),
    };
    const tamperedCheck = await checkPluginArchive(zipSync(tamperedServer));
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
    const brokenSyntaxCheck = await checkPluginArchive(zipSync(brokenSyntaxServer));
    expect(brokenSyntaxCheck.ok).toBe(false);
    expect(brokenSyntaxCheck.diagnostics).toEqual(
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
    const driftCheck = await checkPluginArchive(built.archiveBytes, { hostCompatTable: driftedTable });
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
    const missingSymbolCheck = await checkPluginArchive(built.archiveBytes, { hostCompatTable: missingSymbolTable });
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
    const epochCheck = await checkPluginArchive(built.archiveBytes, { hostCompatTable: nextEpochTable });
    expect(epochCheck.ok).toBe(false);
    expect(epochCheck.diagnostics.some(d => d.code === 'CONTRACT_EPOCH_MISMATCH')).toBe(true);

    // Optional serverHostImport runtime smoke check: healthy, setup throw, and missing registration.
    const smokeManifest = {
      schemaVersion: 1,
      id: 'acme.smoke',
      name: 'Acme Smoke',
      version: '0.1.0',
      hostCompat: {
        hostContractEpoch: HOST_COMPAT_TABLE.hostContractEpoch,
        server: { zod: { z: HOST_COMPAT_TABLE.packages.zod!.z! } },
      },
      contributions: { upstreams: [{ kind: 'smoke', displayName: 'Smoke' }] },
      server: { entry: 'server/index.mjs' },
    };
    const smokeHostImport = createHostImport({ zod: { z: 'ZOD_MOCK' } });

    const healthyArchive = zipSync({
      'manifest.json': strToU8(JSON.stringify(smokeManifest)),
      'server/index.mjs': strToU8(
        'export default (__flowayImport) => { const { z } = __flowayImport("zod"); return { setup(ctx) { ctx.registerUpstream({ kind: "smoke", z }); } }; };\n',
      ),
    });
    const healthySmoke = await checkPluginArchive(healthyArchive, { serverHostImport: smokeHostImport });
    expect(healthySmoke.ok).toBe(true);
    expect(healthySmoke.diagnostics).toEqual([]);

    const throwingArchive = zipSync({
      'manifest.json': strToU8(JSON.stringify(smokeManifest)),
      'server/index.mjs': strToU8(
        'export default () => ({ setup() { throw new Error("boom in setup"); } });\n',
      ),
    });
    const throwingSmoke = await checkPluginArchive(throwingArchive, { serverHostImport: smokeHostImport });
    expect(throwingSmoke.ok).toBe(false);
    expect(throwingSmoke.diagnostics).toEqual([
      expect.objectContaining({ side: 'server', code: 'SETUP_THROW', detail: 'boom in setup' }),
    ]);

    const missingRegArchive = zipSync({
      'manifest.json': strToU8(JSON.stringify(smokeManifest)),
      'server/index.mjs': strToU8(
        'export default () => ({ setup() {} });\n',
      ),
    });
    const missingRegSmoke = await checkPluginArchive(missingRegArchive, { serverHostImport: smokeHostImport });
    expect(missingRegSmoke.ok).toBe(false);
    expect(missingRegSmoke.diagnostics).toEqual([
      expect.objectContaining({ side: 'server', code: 'SETUP_THROW', detail: 'smoke' }),
    ]);
  }, 30_000);
});
