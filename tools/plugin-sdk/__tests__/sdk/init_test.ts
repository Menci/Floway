import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { runRepoCli } from '../../src/repo/cli.ts';
import { buildPluginArchive } from '../../src/sdk/builder.ts';
import { checkPluginArchive, discoverSinglePluginArchive } from '../../src/sdk/checker.ts';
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
  test('scaffolds complete plugin workspace with quote escaping, path-free scripts, and builds into a valid .flwplg', async () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-plugin-init-'));
    const pluginDir = join(root, 'oreilly-ai');
    try {
      const result = initPluginProject(pluginDir, {
        id: 'acme.oreilly-ai',
        kind: 'oreilly-ai',
        displayName: "O'Reilly AI",
        url: 'https://floway.example.com',
      });

      expect(result.pluginId).toBe('acme.oreilly-ai');
      expect(result.upstreamKind).toBe('acme.oreilly-ai:oreilly-ai');
      expect(result.displayName).toBe("O'Reilly AI");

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

      const envFile = readFileSync(join(pluginDir, '.env'), 'utf8');
      expect(envFile).toBe('FLOWAY_URL=https://floway.example.com\nFLOWAY_ADMIN_KEY=\n');

      const envExample = readFileSync(join(pluginDir, '.env.example'), 'utf8');
      expect(envExample).toContain('FLOWAY_URL=http://127.0.0.1:8788');
      expect(envExample).toContain('FLOWAY_ADMIN_KEY=');

      const pkgJson = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as {
        readonly scripts: Record<string, string>;
        readonly devDependencies: Record<string, string>;
      };
      expect(pkgJson.scripts).toEqual({
        build: 'floway-plugin build --config ./floway.plugin.ts --out ./dist',
        check: 'floway-plugin check',
        typecheck: 'tsc --noEmit',
        'update-sdk': 'floway-plugin update-sdk',
        upload: 'floway-plugin upload',
        'upload:dry-run': 'floway-plugin upload --dry-run',
      });
      expect(pkgJson.devDependencies['@floway-dev/plugin-sdk']).toBe('latest');

      const gitignore = readFileSync(join(pluginDir, '.gitignore'), 'utf8');
      expect(gitignore).toContain('.env');
      expect(gitignore).toContain('dist/');
      expect(gitignore).toContain('.floway/');
      expect(gitignore).toContain('node_modules/');

      const skillMd = readFileSync(join(pluginDir, '.agents/skills/floway-plugin/SKILL.md'), 'utf8');
      expect(skillMd).toContain('Plugins ALWAYS adapt to the host');
      expect(skillMd).toContain('internalHostModules');
      expect(skillMd).toContain('is NOT a stability or backwards-compatibility guarantee');
      expect(skillMd).not.toContain('--upgrade');

      const webEntry = readFileSync(join(pluginDir, 'src/web/index.tsx'), 'utf8');
      expect(webEntry).toContain('upstreamVendorLocaleNamespace');

      expect(() => initPluginProject(pluginDir)).toThrow(/Refusing to overwrite/);

      const outDir = join(pluginDir, 'dist');
      const built = await buildPluginArchive({
        configPath: join(pluginDir, 'floway.plugin.ts'),
        outDir,
      });
      expect(existsSync(built.archivePath)).toBe(true);
      expect(built.manifest.id).toBe('acme.oreilly-ai');
      expect(built.manifest.contributions.upstreams).toEqual([
        { kind: 'acme.oreilly-ai:oreilly-ai', displayName: "O'Reilly AI" },
      ]);

      const checked = await checkPluginArchive(built.archiveBytes);
      expect(checked.archiveError).toBeNull();
      expect(checked.diagnostics).toEqual([]);
      expect(checked.ok).toBe(true);

      // Path-free `check` auto-discovers the single .flwplg archive in ./dist.
      expect(discoverSinglePluginArchive(outDir)).toBe(built.archivePath);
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

      // Multiple archives in dist produce a crisp disambiguation error.
      writeFileSync(join(outDir, 'other-0.1.0.flwplg'), 'dummy', 'utf8');
      expect(() => discoverSinglePluginArchive(outDir)).toThrow(/Multiple \.flwplg archives found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test('preserves existing .env on --force, seeds FLOWAY_URL from env, validates version, and resolves SDK tarball / non-path specs', () => {
    const root = mkdtempSync(join(tmpdir(), 'floway-plugin-init-opts-'));
    const prevFlowayUrl = process.env.FLOWAY_URL;
    try {
      expect(() => initPluginProject(join(root, 'bad-ver-1'), { version: '' })).toThrow(/Invalid version/);
      expect(() => initPluginProject(join(root, 'bad-ver-2'), { version: '../1.0.0' })).toThrow(/Invalid version/);
      expect(() => initPluginProject(join(root, 'bad-ver-3'), { version: '1.0 0' })).toThrow(/Invalid version/);
      expect(() => initPluginProject(join(root, 'bad-prefix'), {
        id: 'acme.my-plugin',
        kind: 'other.plugin:foo',
      })).toThrow(/acme\.my-plugin:<slug>/);

      const explicitNamespaced = initPluginProject(join(root, 'explicit-ns'), {
        id: 'acme.my-plugin',
        kind: 'acme.my-plugin:custom-slug',
      });
      expect(explicitNamespaced.upstreamKind).toBe('acme.my-plugin:custom-slug');

      process.env.FLOWAY_URL = 'http://127.0.0.1:9999';
      const wsDir = join(root, 'ws-plugin');
      initPluginProject(wsDir, { version: '0.1.0', sdkTarball: 'workspace:*' });
      expect(readFileSync(join(wsDir, '.env'), 'utf8')).toBe('FLOWAY_URL=http://127.0.0.1:9999\nFLOWAY_ADMIN_KEY=\n');
      const wsPkg = JSON.parse(readFileSync(join(wsDir, 'package.json'), 'utf8')) as {
        readonly version: string;
        readonly devDependencies: Record<string, string>;
      };
      expect(wsPkg.version).toBe('0.1.0');
      expect(wsPkg.devDependencies['@floway-dev/plugin-sdk']).toBe('workspace:*');

      const customEnv = 'FLOWAY_URL=https://prod.example.com\nFLOWAY_ADMIN_KEY=super-secret-key\n';
      writeFileSync(join(wsDir, '.env'), customEnv, 'utf8');
      const forcedResult = initPluginProject(wsDir, {
        version: '0.2.0',
        force: true,
        url: 'http://127.0.0.1:1234',
      });
      expect(forcedResult.createdFiles).not.toContain('.env');
      expect(readFileSync(join(wsDir, '.env'), 'utf8')).toBe(customEnv);
      const wsPkgAfterForce = JSON.parse(readFileSync(join(wsDir, 'package.json'), 'utf8')) as {
        readonly version: string;
        readonly devDependencies: Record<string, string>;
      };
      expect(wsPkgAfterForce.version).toBe('0.2.0');
      expect(wsPkgAfterForce.devDependencies['@floway-dev/plugin-sdk']).toBe('workspace:*');

      const tarballDir = join(root, 'tarball-plugin');
      mkdirSync(join(tarballDir, '.floway'), { recursive: true });
      writeFileSync(join(tarballDir, '.floway/floway-plugin-sdk-0.2.0.tgz'), 'fake-tgz', 'utf8');
      initPluginProject(tarballDir);
      const tarballPkg = JSON.parse(readFileSync(join(tarballDir, 'package.json'), 'utf8')) as {
        readonly devDependencies: Record<string, string>;
      };
      expect(tarballPkg.devDependencies['@floway-dev/plugin-sdk']).toBe(
        'file:./.floway/floway-plugin-sdk-0.2.0.tgz',
      );
    } finally {
      if (prevFlowayUrl === undefined) {
        delete process.env.FLOWAY_URL;
      } else {
        process.env.FLOWAY_URL = prevFlowayUrl;
      }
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
      ['help', 'update-sdk'],
      ['help', 'upload'],
      ['help', 'generate-host-compat'],
      ['help', 'pack-sdk'],
      ['init', '--help'],
      ['build', '--help'],
      ['check', '--help'],
      ['update-sdk', '--help'],
      ['upload', '--help'],
      ['generate-host-compat', '-h'],
      ['pack-sdk', '-h'],
      ['--version'],
    ]) {
      const cap = createCapturedStreams();
      expect(await runRepoCli(args, cap.streams), `args: ${args.join(' ')}`).toBe(0);
      expect(cap.stderr).toEqual([]);
      expect(cap.stdout.join('\n').length).toBeGreaterThan(0);
    }

    // SDK CLI exposes public commands only (no generate-host-compat or pack-sdk).
    const sdkHelp = createCapturedStreams();
    expect(await runSdkCli(['--help'], sdkHelp.streams)).toBe(0);
    const sdkHelpText = sdkHelp.stdout.join('\n');
    expect(sdkHelpText).toContain('update-sdk');
    expect(sdkHelpText).toContain('upload');
    expect(sdkHelpText).not.toContain('generate-host-compat');
    expect(sdkHelpText).not.toContain('pack-sdk');

    // `update-sdk` has no `--admin-key`; `upload` has no `--upgrade` or `--id`.
    const updateHelp = createCapturedStreams();
    expect(await runSdkCli(['update-sdk', '--help'], updateHelp.streams)).toBe(0);
    expect(updateHelp.stdout.join('\n')).not.toContain('--admin-key');

    const uploadHelp = createCapturedStreams();
    expect(await runSdkCli(['upload', '--help'], uploadHelp.streams)).toBe(0);
    expect(uploadHelp.stdout.join('\n')).not.toContain('--upgrade');
    expect(uploadHelp.stdout.join('\n')).not.toContain('--id');

    // Mutually exclusive --builtin and --config.
    const mutexCap = createCapturedStreams();
    expect(await runRepoCli(['build', '--builtin', 'azure', '--config', './floway.plugin.ts'], mutexCap.streams)).toBe(1);
    expect(mutexCap.stderr.join('\n')).toContain('cannot be used together');

    // Unexpected extra positional argument on init, check, and upload.
    const extraInitCap = createCapturedStreams();
    expect(await runRepoCli(['init', './a', './b'], extraInitCap.streams)).toBe(1);
    expect(extraInitCap.stderr.join('\n')).toContain('Unexpected extra argument');

    const extraCheckCap = createCapturedStreams();
    expect(await runRepoCli(['check', './a.flwplg', './b.flwplg'], extraCheckCap.streams)).toBe(1);
    expect(extraCheckCap.stderr.join('\n')).toContain('Unexpected extra argument');

    const extraUploadCap = createCapturedStreams();
    expect(await runRepoCli(['upload', './a.flwplg', './b.flwplg'], extraUploadCap.streams)).toBe(1);
    expect(extraUploadCap.stderr.join('\n')).toContain('Unexpected extra argument');

    // generate-host-compat --out + --check --out round-trip.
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
