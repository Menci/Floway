import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { buildPluginArchive } from '../src/builder.ts';
import { checkPluginArchive } from '../src/checker.ts';
import { runCli } from '../src/cli.ts';
import { initPluginProject } from '../src/init.ts';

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

      // Refuses overwrite unless force is passed.
      expect(() => initPluginProject(pluginDir)).toThrow(/Refusing to overwrite/);

      // End-to-end build and offline check of the freshly scaffolded plugin!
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

      // Verify CLI `check` and `generate-host-compat --check` exit 0.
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
});
