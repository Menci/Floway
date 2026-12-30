import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, test } from 'vitest';

import {
  buildBuiltinPluginArchive,
  discoverBuiltinUpstreamVendors,
} from '../../src/repo/builtin-builder.ts';
import { checkPluginArchive } from '../../src/sdk/checker.ts';

const SDK_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TSX_BIN = join(SDK_ROOT, 'node_modules/.bin/tsx');
const REPO_CLI = join(SDK_ROOT, 'src/repo/cli.ts');

const discoveredVendors = discoverBuiltinUpstreamVendors();

describe('buildBuiltinPluginArchive', () => {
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
      expect(built.manifest.contributions.upstreams![0]!.overridesBuiltin).toBe(true);
      if (vendor === 'azure' || vendor === 'custom') {
        expect(built.manifest.internalHostModules).toBeUndefined();
      } else {
        expect(built.manifest.internalHostModules?.server?.length ?? 0).toBeGreaterThan(0);
      }
      expect(built.files).toEqual([
        'manifest.json',
        'server/index.mjs',
        'web/index.mjs',
        'web/locales/en.json',
        'web/locales/zh-Hans.json',
        'web/style.css',
      ]);

      const check = await checkPluginArchive(built.archiveBytes);
      expect(check.archiveError).toBeNull();
      expect(check.diagnostics).toEqual([]);
      expect(check.ok).toBe(true);
      expect(check.manifest).toEqual(built.manifest);

      const unzipped = unzipSync(built.archiveBytes);
      const webCode = strFromU8(unzipped['web/index.mjs']!);
      const css = strFromU8(unzipped['web/style.css']!);
      const localeEn = JSON.parse(strFromU8(unzipped['web/locales/en.json']!)) as Record<string, unknown>;
      const localeZh = JSON.parse(strFromU8(unzipped['web/locales/zh-Hans.json']!)) as Record<string, unknown>;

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

  test('produces deterministic byte-for-byte identical archives across timezones', () => {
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

      const utcRaw = readFileSync(join(utcDir, utcFiles[0]!));
      const laRaw = readFileSync(join(laDir, laFiles[0]!));
      expect(utcRaw.equals(laRaw)).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
