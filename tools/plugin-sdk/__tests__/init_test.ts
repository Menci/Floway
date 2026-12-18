import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { buildPluginArchive } from '../src/builder.ts';
import { checkPluginArchive } from '../src/checker.ts';
import { runCli } from '../src/cli.ts';
import { initPluginProject } from '../src/init.ts';
import {
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
} from '@floway-dev/gateway-plugins-shared';

describe('initPluginProject & CLI', () => {
  test('scaffolds complete plugin workspace with .env.example, .gitignore, SKILL.md, and builds into a valid .flwplg', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-plugin-init-'));
    const pluginDir = join(root, 'acme-ai');
    try {
      const result = initPluginProject(pluginDir, {
        id: 'acme.ai-upstream',
        kind: 'acme-ai',
        displayName: 'Acme AI',
      });

      expect(result.pluginId).toBe('acme.ai-upstream');
      expect(result.upstreamKind).toBe('acme-ai');
      expect(result.displayName).toBe('Acme AI');

      const expectedFiles = [
        '.agents/skills/floway-plugin/SKILL.md',
        '.env',
        '.env.example',
        '.gitignore',
        'AGENTS.md',
        'floway.plugin.ts',
        'package.json',
        'src/server/index.ts',
        'src/web/index.tsx',
        'src/web/locales/en.ts',
        'src/web/locales/zh-Hans.ts',
        'tsconfig.json',
      ];
      expect(result.createdFiles).toEqual(expectedFiles);
      for (const rel of expectedFiles) {
        expect(existsSync(join(pluginDir, rel)), `missing ${rel}`).toBe(true);
      }

      const envExample = readFileSync(join(pluginDir, '.env.example'), 'utf8');
      expect(envExample).toContain('FLOWAY_URL=http://127.0.0.1:8788');
      expect(envExample).toContain('FLOWAY_ADMIN_KEY=');

      const gitignore = readFileSync(join(pluginDir, '.gitignore'), 'utf8');
      expect(gitignore).toContain('.env');
      expect(gitignore).toContain('dist/');
      expect(gitignore).toContain('.floway/');
      expect(gitignore).toContain('node_modules/');

      const skillMd = readFileSync(join(pluginDir, '.agents/skills/floway-plugin/SKILL.md'), 'utf8');
      expect(skillMd).toContain('Plugins ALWAYS adapt to the host');

      expect(() => initPluginProject(pluginDir)).toThrow(/Refusing to overwrite/);

      const outDir = join(pluginDir, 'dist');
      const built = await buildPluginArchive({
        configPath: join(pluginDir, 'floway.plugin.ts'),
        outDir,
      });
      expect(existsSync(built.archivePath)).toBe(true);
      expect(built.manifest.id).toBe('acme.ai-upstream');
      expect(built.manifest.contributions.upstreams).toEqual([
        { kind: 'acme-ai', displayName: 'Acme AI' },
      ]);

      const checked = checkPluginArchive(built.archiveBytes);
      expect(checked.errors).toEqual([]);
      expect(checked.diagnostics).toEqual([]);
      expect(checked.ok).toBe(true);

      const stdout: string[] = [];
      const stderr: string[] = [];
      const streams = {
        stdout: (line: string) => { stdout.push(line); },
        stderr: (line: string) => { stderr.push(line); },
      };

      expect(await runCli(['check', built.archivePath], streams)).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout.some(line => line.includes('acme.ai-upstream@0.1.0'))).toBe(true);

      expect(await runCli(['generate-host-compat', '--check'], streams)).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('SKILL.md whitelisted host module lists match HOST_SERVER_MODULE_SPECIFIERS and HOST_WEB_MODULE_SPECIFIERS verbatim', () => {
    const skillMd = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
    const extractSectionSpecifiers = (heading: string): string[] => {
      const start = skillMd.indexOf(heading);
      expect(start, `missing heading ${heading}`).toBeGreaterThanOrEqual(0);
      const rest = skillMd.slice(start + heading.length);
      const nextHeading = rest.search(/\n#{2,3}\s/);
      const section = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
      return [...section.matchAll(/^- `([^`]+)`$/gm)].map(match => match[1]!);
    };

    expect(extractSectionSpecifiers('### Server (`HOST_SERVER_MODULE_SPECIFIERS`)')).toEqual([
      ...HOST_SERVER_MODULE_SPECIFIERS,
    ]);
    expect(extractSectionSpecifiers('### Web (`HOST_WEB_MODULE_SPECIFIERS`)')).toEqual([
      ...HOST_WEB_MODULE_SPECIFIERS,
    ]);
  });
});
