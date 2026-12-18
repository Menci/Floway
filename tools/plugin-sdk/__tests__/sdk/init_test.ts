import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { runRepoCli } from '../../src/repo/cli.ts';
import { buildPluginArchive } from '../../src/sdk/builder.ts';
import { discoverSinglePluginArchive } from '../../src/sdk/checker.ts';
import { runSdkCli, type CliStreams } from '../../src/sdk/cli-commands.ts';
import { initPluginProject } from '../../src/sdk/init.ts';

const createCapturedStreams = (): {
  readonly stdout: string[];
  readonly stderr: string[];
  readonly streams: CliStreams;
} => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    streams: {
      stdout: line => { stdout.push(line); },
      stderr: line => { stderr.push(line); },
    },
  };
};

describe('initPluginProject & CLI', () => {
  test('scaffolds complete plugin workspace with quote escaping, path-free check script, and builds into a valid .flwplg', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-plugin-init-'));
    const pluginDir = join(root, 'oreilly-ai');
    try {
      const result = initPluginProject(pluginDir, {
        id: 'acme.oreilly-ai',
        kind: 'oreilly-ai',
        displayName: "O'Reilly AI",
      });

      expect(result.pluginId).toBe('acme.oreilly-ai');
      expect(result.upstreamKind).toBe('oreilly-ai');
      expect(result.displayName).toBe("O'Reilly AI");

      const expectedFiles = [
        '.gitignore',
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

      expect(() => initPluginProject(pluginDir)).toThrow(/Refusing to overwrite/);

      const outDir = join(pluginDir, 'dist');
      const built = await buildPluginArchive({
        configPath: join(pluginDir, 'floway.plugin.ts'),
        outDir,
      });
      expect(existsSync(built.archivePath)).toBe(true);
      expect(built.manifest.id).toBe('acme.oreilly-ai');
      expect(built.manifest.contributions.upstreams).toEqual([
        { kind: 'oreilly-ai', displayName: "O'Reilly AI" },
      ]);

      const prevCwd = process.cwd();
      process.chdir(pluginDir);
      try {
        const cap = createCapturedStreams();
        expect(await runRepoCli(['check'], cap.streams)).toBe(0);
        expect(cap.stderr).toEqual([]);
        expect(cap.stdout.some(line => line.includes('acme.oreilly-ai@0.1.0'))).toBe(true);
      } finally {
        process.chdir(prevCwd);
      }

      writeFileSync(join(outDir, 'other-0.1.0.flwplg'), 'dummy', 'utf8');
      expect(() => discoverSinglePluginArchive(outDir)).toThrow(/Multiple \.flwplg archives found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('validates version and allows overwriting with --force', () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-plugin-init-opts-'));
    try {
      expect(() => initPluginProject(join(root, 'bad-ver-1'), { version: '' })).toThrow(/Invalid version/);

      const targetDir = join(root, 'force-plugin');
      initPluginProject(targetDir, { version: '0.1.0' });
      const forced = initPluginProject(targetDir, { version: '0.2.0', force: true });
      expect(forced.createdFiles).toContain('package.json');
      const pkg = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8')) as {
        readonly version: string;
      };
      expect(pkg.version).toBe('0.2.0');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('supports --help, help <subcommand>, --version, and rejects extra positionals and mutually exclusive flags', async () => {
    for (const args of [
      ['--help'],
      ['-h'],
      ['help'],
      ['help', 'init'],
      ['help', 'check'],
      ['init', '--help'],
      ['generate-host-compat', '-h'],
      ['--version'],
    ]) {
      const cap = createCapturedStreams();
      expect(await runRepoCli(args, cap.streams), `args: ${args.join(' ')}`).toBe(0);
      expect(cap.stderr).toEqual([]);
      expect(cap.stdout.join('\n').length).toBeGreaterThan(0);
    }

    const sdkHelp = createCapturedStreams();
    expect(await runSdkCli(['--help'], sdkHelp.streams)).toBe(0);
    expect(sdkHelp.stdout.join('\n')).not.toContain('generate-host-compat');

    const mutexCap = createCapturedStreams();
    expect(await runRepoCli(['build', '--builtin', 'azure', '--config', './floway.plugin.ts'], mutexCap.streams)).toBe(1);
    expect(mutexCap.stderr.join('\n')).toContain('cannot be used together');

    const extraInitCap = createCapturedStreams();
    expect(await runRepoCli(['init', './a', './b'], extraInitCap.streams)).toBe(1);
    expect(extraInitCap.stderr.join('\n')).toContain('Unexpected extra argument');

    const tempDir = mkdtempSync(join(tmpdir(), 'floway-cli-compat-'));
    try {
      const outPath = join(tempDir, 'host-compat.generated.ts');
      const writeCap = createCapturedStreams();
      expect(await runRepoCli(['generate-host-compat', '--out', outPath], writeCap.streams)).toBe(0);
      expect(writeCap.stdout.join('\n')).toContain('Updated');

      const checkCap = createCapturedStreams();
      expect(await runRepoCli(['generate-host-compat', '--check', '--out', outPath], checkCap.streams)).toBe(0);
      expect(checkCap.stdout.join('\n')).toContain('up to date');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 45_000);
});
