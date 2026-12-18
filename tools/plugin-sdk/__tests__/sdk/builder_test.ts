import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import '../../src/repo/register-host-compat.ts';

import { buildPluginArchive } from '../../src/sdk/builder.ts';
import { checkPluginArchive } from '../../src/sdk/checker.ts';
import {
  createHostImport,
  HOST_COMPAT_TABLE,
  type HostCompatTable,
} from '@floway-dev/gateway-plugins-shared';

describe('buildPluginArchive & checkPluginArchive', () => {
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

  test('checkPluginArchive reports corrupted zips, residual imports, syntax errors, signature drift, missing symbols, and runtime smoke checks', async () => {
    const invalidZip = await checkPluginArchive(new Uint8Array([1, 2, 3, 4]));
    expect(invalidZip.ok).toBe(false);
    expect(invalidZip.errors[0]).toContain('Invalid plugin ZIP archive');

    const root = mkdtempSync(join(tmpdir(), 'floway-checker-fixture-'));
    let built: Awaited<ReturnType<typeof buildPluginArchive>>;
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(
        join(root, 'src/server/index.ts'),
        "import { z } from 'zod';\nexport const setup = () => z.string();\n",
        'utf8',
      );
      writeFileSync(
        join(root, 'floway.plugin.ts'),
        [
          "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
          'export default defineFlowayPlugin({',
          "  id: 'acme.checker-fixture',",
          "  name: 'Acme Checker Fixture',",
          "  version: '0.1.0',",
          '  contributions: {},',
          "  server: { entry: './src/server/index.ts' },",
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      built = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const entries = unzipSync(built.archiveBytes);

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
