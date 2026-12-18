import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { runCli } from '../src/repo/cli.ts';
import { buildPluginArchive } from '../src/sdk/builder.ts';
import { checkPluginArchive, discoverSinglePluginArchive } from '../src/sdk/checker.ts';
import { runSdkCli, type CliStreams } from '../src/sdk/cli-commands.ts';
import { initPluginProject } from '../src/sdk/init.ts';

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

      const pkgJson = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as {
        readonly scripts: Record<string, string>;
        readonly devDependencies: Record<string, string>;
      };
      expect(pkgJson.scripts.check).toBe('floway-plugin check');
      expect(pkgJson.devDependencies['@floway-dev/plugin-sdk']).toBe('latest');

      const gitignore = readFileSync(join(pluginDir, '.gitignore'), 'utf8');
      expect(gitignore).toContain('dist/');
      expect(gitignore).toContain('node_modules/');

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

      const checked = await checkPluginArchive(built.archiveBytes);
      expect(checked.errors).toEqual([]);
      expect(checked.diagnostics).toEqual([]);
      expect(checked.ok).toBe(true);

      // Path-free `check` auto-discovers the single .flwplg archive in ./dist.
      expect(discoverSinglePluginArchive(outDir)).toBe(built.archivePath);
      const prevCwd = process.cwd();
      process.chdir(pluginDir);
      try {
        const cap = createCapturedStreams();
        expect(await runCli(['check'], cap.streams)).toBe(0);
        expect(cap.stderr).toEqual([]);
        expect(cap.stdout.some(line => line.includes('acme.oreilly-ai@0.1.0'))).toBe(true);
      } finally {
        process.chdir(prevCwd);
      }

      // Multiple archives in dist produce a crisp disambiguation error.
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
      expect(() => initPluginProject(join(root, 'bad-ver-2'), { version: '../1.0.0' })).toThrow(/Invalid version/);
      expect(() => initPluginProject(join(root, 'bad-ver-3'), { version: '1.0 0' })).toThrow(/Invalid version/);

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
      ['help', 'build'],
      ['help', 'check'],
      ['help', 'generate-host-compat'],
      ['init', '--help'],
      ['build', '--help'],
      ['check', '--help'],
      ['generate-host-compat', '-h'],
      ['--version'],
    ]) {
      const cap = createCapturedStreams();
      expect(await runCli(args, cap.streams), `args: ${args.join(' ')}`).toBe(0);
      expect(cap.stderr).toEqual([]);
      expect(cap.stdout.join('\n').length).toBeGreaterThan(0);
    }

    // SDK CLI does not expose repo-only generate-host-compat.
    const sdkHelp = createCapturedStreams();
    expect(await runSdkCli(['--help'], sdkHelp.streams)).toBe(0);
    expect(sdkHelp.stdout.join('\n')).not.toContain('generate-host-compat');

    // Mutually exclusive --builtin and --config.
    const mutexCap = createCapturedStreams();
    expect(await runCli(['build', '--builtin', 'azure', '--config', './floway.plugin.ts'], mutexCap.streams)).toBe(1);
    expect(mutexCap.stderr.join('\n')).toContain('cannot be used together');

    // Unexpected extra positional argument on init and check.
    const extraInitCap = createCapturedStreams();
    expect(await runCli(['init', './a', './b'], extraInitCap.streams)).toBe(1);
    expect(extraInitCap.stderr.join('\n')).toContain('Unexpected extra argument');

    const extraCheckCap = createCapturedStreams();
    expect(await runCli(['check', './a.flwplg', './b.flwplg'], extraCheckCap.streams)).toBe(1);
    expect(extraCheckCap.stderr.join('\n')).toContain('Unexpected extra argument');

    // generate-host-compat --out + --check --out round-trip.
    const tempDir = mkdtempSync(join(tmpdir(), 'floway-cli-compat-'));
    try {
      const outPath = join(tempDir, 'host-compat.generated.ts');
      const writeCap = createCapturedStreams();
      expect(await runCli(['generate-host-compat', '--out', outPath], writeCap.streams)).toBe(0);
      expect(writeCap.stdout.join('\n')).toContain('Updated');

      const checkCap = createCapturedStreams();
      expect(await runCli(['generate-host-compat', '--check', '--out', outPath], checkCap.streams)).toBe(0);
      expect(checkCap.stdout.join('\n')).toContain('up to date');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 45_000);
});
