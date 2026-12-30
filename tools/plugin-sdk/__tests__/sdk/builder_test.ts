import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import '../../src/repo/register-host-compat.ts';

import { buildPluginArchive } from '../../src/sdk/builder.ts';
import { checkPluginArchive } from '../../src/sdk/checker.ts';
import { parseFlowayPluginConfig } from '../../src/sdk/config.ts';
import {
  collectRequiredHostContractTypes,
  HOST_COMPAT_TABLE,
  type HostCompatTable,
  type PluginContributions,
  type PluginSide,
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
      expect(checkedV1.archiveError).toBeNull();
      expect(checkedV1.diagnostics).toEqual([]);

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

  test('removes stale archives matching manifest.id while preserving prefix-colliding plugins and non-ZIP files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-builder-stale-id-'));
    try {
      mkdirSync(join(root, 'src/web'), { recursive: true });
      writeFileSync(join(root, 'src/web/index.tsx'), 'export const setup = () => {};\n', 'utf8');
      writeFileSync(
        join(root, 'floway.plugin.ts'),
        [
          "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
          'export default defineFlowayPlugin({',
          "  id: 'acme.foo',",
          "  name: 'Acme Foo',",
          "  version: '0.1.0',",
          '  contributions: {},',
          "  web: { entry: './src/web/index.tsx' },",
          '});',
          '',
        ].join('\n'),
        'utf8',
      );

      const outDir = join(root, 'dist');
      mkdirSync(outDir, { recursive: true });
      writeFileSync(
        join(outDir, 'acme.foo-0.0.1.flwplg'),
        zipSync({ 'manifest.json': strToU8(JSON.stringify({ id: 'acme.foo', version: '0.0.1' })) }),
      );
      writeFileSync(
        join(outDir, 'acme.foo-bar-0.1.0.flwplg'),
        zipSync({ 'manifest.json': strToU8(JSON.stringify({ id: 'acme.foo-bar', version: '0.1.0' })) }),
      );
      writeFileSync(join(outDir, 'acme.foo-unreadable.flwplg'), 'not-a-zip', 'utf8');

      const built = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        outDir,
      });

      expect(built.archivePath).toBe(join(outDir, 'acme.foo-0.1.0.flwplg'));
      expect(readdirSync(outDir).sort()).toEqual([
        'acme.foo-0.1.0.flwplg',
        'acme.foo-bar-0.1.0.flwplg',
        'acme.foo-unreadable.flwplg',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('checkPluginArchive reports corrupted zips, residual imports, syntax errors, signature drift, and missing symbols', async () => {
    const invalidZip = await checkPluginArchive(new Uint8Array([1, 2, 3, 4]));
    expect(invalidZip.ok).toBe(false);
    expect(invalidZip.archiveError).toContain('Invalid plugin ZIP archive');
    expect(invalidZip.diagnostics).toEqual([]);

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
    expect(tamperedCheck.archiveError).toBeNull();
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
    expect(brokenSyntaxCheck.archiveError).toBeNull();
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
    expect(driftCheck.archiveError).toBeNull();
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
    expect(missingSymbolCheck.archiveError).toBeNull();
    expect(missingSymbolCheck.diagnostics).toEqual([
      expect.objectContaining({
        side: 'server',
        severity: 'error',
        code: 'MISSING_HOST_SYMBOL',
        packageName: 'zod',
        symbolName: 'z',
      }),
    ]);
  }, 30_000);

  test('enforces bidirectional internalHostModules declarations at build time and check time', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-builder-internal-tier-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      writeFileSync(
        join(root, 'src/server/index.ts'),
        "import { fetchOnStream } from '@floway-dev/http';\nexport const setup = () => fetchOnStream;\n",
        'utf8',
      );

      const writeConfig = (internalHostModules?: string, extraImport = '') => {
        writeFileSync(
          join(root, 'floway.plugin.ts'),
          [
            `import { defineFlowayPlugin${extraImport} } from '@floway-dev/plugin-sdk';`,
            ...(extraImport ? ['void HOST_SERVER_MODULE_LEVELS;'] : []),
            'export default defineFlowayPlugin({',
            "  id: 'acme.internal-tier',",
            "  name: 'Acme Internal Tier',",
            "  version: '0.1.0',",
            ...(internalHostModules !== undefined ? [`  internalHostModules: ${internalHostModules},`] : []),
            '  contributions: {},',
            "  server: { entry: './src/server/index.ts' },",
            '});',
            '',
          ].join('\n'),
          'utf8',
        );
      };

      writeConfig();
      await expect(buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      })).rejects.toThrow();

      writeConfig("{ server: ['@floway-dev/http', '@floway-dev/platform'] }");
      await expect(buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      })).rejects.toThrow();

      writeConfig("{ server: ['@floway-dev/http', '@floway-dev/pipeline'] }");
      await expect(buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      })).rejects.toThrow();

      writeConfig("{ server: ['@floway-dev/http'] }", ', HOST_SERVER_MODULE_LEVELS');
      const built = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      });
      expect(built.manifest.internalHostModules).toEqual({
        server: ['@floway-dev/http'],
      });
      const checked = await checkPluginArchive(built.archiveBytes);
      expect(checked.ok).toBe(true);
      expect(checked.diagnostics).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('parseFlowayPluginConfig rejects web-only customModelMetadata', () => {
    let error: unknown;
    try {
      parseFlowayPluginConfig({
        id: 'acme.meta',
        name: 'Acme Meta',
        version: '0.1.0',
        contributions: {
          customModelMetadata: [{ id: 'acme.meta:pricing', displayName: 'Pricing' }],
        },
        web: { entry: './src/web/index.tsx' },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      issues: [
        expect.objectContaining({
          path: ['contributions', 'customModelMetadata'],
        }),
      ],
    });
  });

  test('records base and declared-contribution contract type hashes with zero runtime imports and surfaces contract drift', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-builder-type-contracts-'));
    try {
      mkdirSync(join(root, 'src/server'), { recursive: true });
      mkdirSync(join(root, 'src/web'), { recursive: true });
      writeFileSync(join(root, 'src/server/index.ts'), 'export const setup = () => {};\n', 'utf8');
      writeFileSync(join(root, 'src/web/index.tsx'), 'export const setup = () => {};\n', 'utf8');

      const expectedContracts = (
        side: PluginSide,
        contributions: PluginContributions,
      ): Record<string, Record<string, string>> => {
        const expected: Record<string, Record<string, string>> = {};
        for (const [specifier, symbols] of Object.entries(collectRequiredHostContractTypes(side, contributions))) {
          expected[specifier] = Object.fromEntries(
            [...symbols].map(symbol => [symbol, HOST_COMPAT_TABLE.packages[specifier]![symbol]!]),
          );
        }
        return expected;
      };

      const writeConfig = (contributions: PluginContributions, includeWeb = true) => {
        writeFileSync(
          join(root, 'floway.plugin.ts'),
          [
            "import { defineFlowayPlugin } from '@floway-dev/plugin-sdk';",
            'export default defineFlowayPlugin({',
            "  id: 'acme.zero-import',",
            "  name: 'Acme Zero Import',",
            "  version: '0.1.0',",
            `  contributions: ${JSON.stringify(contributions)},`,
            "  server: { entry: './src/server/index.ts' },",
            ...(includeWeb ? ["  web: { entry: './src/web/index.tsx' },"] : []),
            '});',
            '',
          ].join('\n'),
          'utf8',
        );
      };

      writeConfig({});
      const baseOnly = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      });

      expect(baseOnly.manifest.hostCompat.server).toEqual(expectedContracts('server', {}));
      expect(baseOnly.manifest.hostCompat.web).toEqual(expectedContracts('web', {}));

      const upstreamContributions: PluginContributions = {
        upstreams: [{ kind: 'acme.zero-import:demo', displayName: 'Demo' }],
      };
      writeConfig(upstreamContributions);
      const withUpstream = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      });

      expect(withUpstream.manifest.hostCompat.server).toEqual(expectedContracts('server', upstreamContributions));
      expect(withUpstream.manifest.hostCompat.web).toEqual(expectedContracts('web', upstreamContributions));
      expect(withUpstream.manifest.hostCompat.server).not.toEqual(baseOnly.manifest.hostCompat.server);
      expect(withUpstream.manifest.hostCompat.web).not.toEqual(baseOnly.manifest.hostCompat.web);

      const upstreamWebTable = HOST_COMPAT_TABLE.packages['@floway-dev/upstream-web']!;
      const driftedContractTable: HostCompatTable = {
        ...HOST_COMPAT_TABLE,
        packages: {
          ...HOST_COMPAT_TABLE.packages,
          '@floway-dev/upstream-web': {
            ...upstreamWebTable,
            UpstreamWebRegistration: '1111111111',
          },
        },
      };
      const driftCheck = await checkPluginArchive(withUpstream.archiveBytes, {
        hostCompatTable: driftedContractTable,
      });
      expect(driftCheck.ok).toBe(true);
      expect(driftCheck.diagnostics).toEqual([
        expect.objectContaining({
          side: 'web',
          severity: 'warning',
          code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
          packageName: '@floway-dev/upstream-web',
          symbolName: 'UpstreamWebRegistration',
        }),
      ]);

      const metaContributions: PluginContributions = {
        customModelMetadata: [{ id: 'acme.zero-import:pricing', displayName: 'Pricing' }],
      };
      writeConfig(metaContributions, false);
      const withMeta = await buildPluginArchive({
        configPath: join(root, 'floway.plugin.ts'),
        writeArchive: false,
      });
      expect(withMeta.manifest.hostCompat.server).toEqual(expectedContracts('server', metaContributions));
      expect(withMeta.manifest.hostCompat.server?.['@floway-dev/upstream-custom-shared']).toEqual({
        CustomModelMetadataContext: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataContext,
        CustomModelMetadataEnricher: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataEnricher,
        CustomModelMetadataEntry: HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!.CustomModelMetadataEntry,
      });

      const driftedMetaTable: HostCompatTable = {
        ...HOST_COMPAT_TABLE,
        packages: {
          ...HOST_COMPAT_TABLE.packages,
          '@floway-dev/upstream-custom-shared': {
            ...HOST_COMPAT_TABLE.packages['@floway-dev/upstream-custom-shared']!,
            CustomModelMetadataEnricher: '2222222222',
          },
        },
      };
      const metaDriftCheck = await checkPluginArchive(withMeta.archiveBytes, {
        hostCompatTable: driftedMetaTable,
      });
      expect(metaDriftCheck.ok).toBe(true);
      expect(metaDriftCheck.diagnostics).toEqual([
        expect.objectContaining({
          side: 'server',
          severity: 'warning',
          code: 'HOST_SYMBOL_SIGNATURE_CHANGED',
          packageName: '@floway-dev/upstream-custom-shared',
          symbolName: 'CustomModelMetadataEnricher',
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
