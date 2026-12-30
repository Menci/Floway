import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import {
  buildPluginArchive,
  initPluginProject,
  loadFlowayAdminConfig,
  loadFlowayUrl,
  runSdkCli,
  updatePluginSdk,
  uploadPluginArchive,
} from '../../src/index.ts';
import { HOST_CONTRACT_EPOCH } from '@floway-dev/gateway-plugins-shared';

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const sha256Hex = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('loadFlowayUrl & loadFlowayAdminConfig', () => {
  test('reads .env with empty-string-aware precedence and requires FLOWAY_ADMIN_KEY for admin operations', () => {
    const dir = makeTempDir('floway-env-');
    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=http://127.0.0.1:9999/\nFLOWAY_ADMIN_KEY=secret-from-dotenv\n', 'utf8');

    expect(loadFlowayUrl({ cwd: dir, env: {} })).toBe('http://127.0.0.1:9999');
    expect(loadFlowayAdminConfig({ cwd: dir, env: {} })).toEqual({
      url: 'http://127.0.0.1:9999',
      adminKey: 'secret-from-dotenv',
    });

    // Empty env strings must not shadow valid values in .env.
    expect(loadFlowayAdminConfig({
      cwd: dir,
      env: { FLOWAY_URL: '   ', FLOWAY_ADMIN_KEY: '' },
    })).toEqual({
      url: 'http://127.0.0.1:9999',
      adminKey: 'secret-from-dotenv',
    });

    expect(loadFlowayAdminConfig({
      cwd: dir,
      env: { FLOWAY_URL: 'https://env.example.com/', FLOWAY_ADMIN_KEY: 'from-env' },
      url: 'https://cli.example.com///',
    })).toEqual({
      url: 'https://cli.example.com',
      adminKey: 'from-env',
    });

    const emptyDir = makeTempDir('floway-env-empty-');
    expect(() => loadFlowayUrl({ cwd: emptyDir, env: {} })).toThrow(/Missing FLOWAY_URL/);
    expect(loadFlowayUrl({ cwd: emptyDir, env: { FLOWAY_URL: 'http://127.0.0.1:8788' } })).toBe('http://127.0.0.1:8788');
    expect(() => loadFlowayAdminConfig({
      cwd: emptyDir,
      env: { FLOWAY_URL: 'http://127.0.0.1:8788' },
    })).toThrow(/Missing FLOWAY_ADMIN_KEY/);
  });
});

describe('updatePluginSdk', () => {
  test('downloads tarball, verifies SHA-256, updates atomically, creates/refreshes SKILL.md only on change, diffs ABI, checks node_modules for upToDate, and rolls back on install failure', async () => {
    const dir = makeTempDir('floway-update-sdk-');
    mkdirSync(join(dir, '.floway'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/@floway-dev/plugin-sdk'), { recursive: true });

    const oldFilename = 'floway-plugin-sdk-00000000-11111111.tgz';
    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=https://floway.example.com\n');
    writeFileSync(join(dir, '.floway', oldFilename), 'old-tarball');
    writeFileSync(
      join(dir, 'node_modules/@floway-dev/plugin-sdk/package.json'),
      JSON.stringify({ name: '@floway-dev/plugin-sdk', version: '0.0.0-00000000' }),
    );
    writeFileSync(
      join(dir, 'node_modules/@floway-dev/plugin-sdk/host-compat.json'),
      JSON.stringify({ hostContractEpoch: 1, packages: { '@floway-dev/upstream': { oldFn: 'aaaaaaaaaa' } } }),
    );
    const initialPkgJson = `${JSON.stringify({
      name: 'demo-plugin',
      private: true,
      devDependencies: { '@floway-dev/plugin-sdk': `file:./.floway/${oldFilename}` },
    }, null, 2)}\n`;
    writeFileSync(join(dir, 'package.json'), initialPkgJson);

    const newTarballBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb]);
    const newSha = sha256Hex(newTarballBytes);
    const newFilename = `floway-plugin-sdk-1234abcd-${newSha.slice(0, 8)}.tgz`;
    const meta = {
      version: '0.0.0-1234abcd',
      commit: '1234abcd00000000',
      sha256: newSha,
      filename: newFilename,
      hostContractEpoch: HOST_CONTRACT_EPOCH,
      generatedAt: '2026-12-18T00:00:00.000Z',
      sizeBytes: newTarballBytes.byteLength,
    };

    const requests: Array<{ url: string; adminKey: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, adminKey: headers.get('x-floway-admin-key') });
      if (url.endsWith('/api/plugins/sdk/meta.json')) {
        return Response.json(meta);
      }
      if (url.endsWith(`/api/plugins/sdk/tarballs/${newFilename}`)) {
        return new Response(newTarballBytes, { status: 200, headers: { 'content-type': 'application/gzip' } });
      }
      return new Response('Not Found', { status: 404 });
    };

    // Failed `pnpm install` must restore package.json, remove the new tarball, and keep the old tarball intact.
    await expect(updatePluginSdk({
      cwd: dir,
      env: {},
      fetchImpl,
      runCommand: () => ({ status: 1, stdout: '', stderr: 'simulated install failure' }),
    })).rejects.toThrow(/simulated install failure/);
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(initialPkgJson);
    expect(existsSync(join(dir, '.floway', oldFilename))).toBe(true);
    expect(existsSync(join(dir, '.floway', newFilename))).toBe(false);

    requests.length = 0;
    const commands: string[] = [];
    const result = await updatePluginSdk({
      cwd: dir,
      env: {},
      fetchImpl,
      runCommand: (command, args) => {
        commands.push(`${command} ${args.join(' ')}`);
        if (args[0] === 'install') {
          // Old tarball must still exist until `pnpm install` returns success.
          expect(existsSync(join(dir, '.floway', oldFilename))).toBe(true);
          writeFileSync(
            join(dir, 'node_modules/@floway-dev/plugin-sdk/host-compat.json'),
            JSON.stringify({ hostContractEpoch: 2, packages: { '@floway-dev/upstream': { oldFn: 'bbbbbbbbbb' } } }),
          );
          writeFileSync(join(dir, 'node_modules/@floway-dev/plugin-sdk/SKILL.md'), '# Updated Skill\n');
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.upToDate).toBe(false);
    // Created `.agents/skills/floway-plugin/SKILL.md` even though it did not exist yet.
    expect(result.skillUpdated).toBe(true);
    expect(result.typecheckRan).toBe(true);
    expect(result.typecheckOk).toBe(true);
    expect(result.compatDiff?.epochChanged).toEqual({ from: 1, to: 2 });
    expect(existsSync(join(dir, '.floway', oldFilename))).toBe(false);
    expect(existsSync(join(dir, '.floway', newFilename))).toBe(true);
    expect(readFileSync(join(dir, '.agents/skills/floway-plugin/SKILL.md'), 'utf8')).toBe('# Updated Skill\n');
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).devDependencies['@floway-dev/plugin-sdk']).toBe(
      `file:./.floway/${newFilename}`,
    );
    expect(commands).toEqual(['pnpm install --ignore-scripts --no-frozen-lockfile', 'pnpm exec tsc --noEmit']);
    expect(requests).toEqual([
      { url: 'https://floway.example.com/api/plugins/sdk/meta.json', adminKey: null },
      { url: `https://floway.example.com/api/plugins/sdk/tarballs/${newFilename}`, adminKey: null },
    ]);

    // When tarball, package.json, and installed node_modules all match, skip commands.
    const second = await updatePluginSdk({
      cwd: dir,
      env: {},
      fetchImpl,
      runCommand: () => {
        throw new Error('Should not run commands when up to date');
      },
    });
    expect(second.upToDate).toBe(true);
    expect(second.ok).toBe(true);

    // Removing node_modules/@floway-dev/plugin-sdk/package.json forces reinstall, and identical SKILL.md reports skillUpdated=false.
    rmSync(join(dir, 'node_modules/@floway-dev/plugin-sdk/package.json'));
    const reinstalled = await updatePluginSdk({
      cwd: dir,
      env: {},
      fetchImpl,
      skipTypecheck: true,
      runCommand: () => {
        writeFileSync(
          join(dir, 'node_modules/@floway-dev/plugin-sdk/package.json'),
          JSON.stringify({ name: '@floway-dev/plugin-sdk', version: meta.version }),
        );
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(reinstalled.upToDate).toBe(false);
    expect(reinstalled.skillUpdated).toBe(false);
  });

  test('rejects corrupted tarball downloads on SHA-256 mismatch', async () => {
    const dir = makeTempDir('floway-update-sdk-bad-sha-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', devDependencies: {} }));

    await expect(updatePluginSdk({
      cwd: dir,
      url: 'https://floway.example.com',
      env: {},
      fetchImpl: async input => {
        if (String(input).endsWith('/meta.json')) {
          return Response.json({
            version: '0.0.0-1234abcd',
            commit: '1234abcd',
            sha256: 'f'.repeat(64),
            filename: 'floway-plugin-sdk-1234abcd-ffffffff.tgz',
            hostContractEpoch: 1,
            generatedAt: '2026-12-18T00:00:00.000Z',
            sizeBytes: 3,
          });
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      },
    })).rejects.toThrow(/SHA-256 mismatch/);
  });
});

describe('uploadPluginArchive', () => {
  test('uses unified idempotent POST /api/plugins, validates locally for admin key, fails on incompatible/partial reports, and surfaces generic PluginUsageRef', async () => {
    const dir = makeTempDir('floway-upload-');
    initPluginProject(dir, { id: 'acme.upload-test', kind: 'acme-upload', displayName: 'Acme Upload' });
    const built = await buildPluginArchive({
      configPath: join(dir, 'floway.plugin.ts'),
      outDir: join(dir, 'dist'),
    });

    // Missing FLOWAY_ADMIN_KEY must fail locally without issuing a network request.
    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=http://127.0.0.1:8788\nFLOWAY_ADMIN_KEY=\n');
    await expect(uploadPluginArchive({
      cwd: dir,
      env: {},
      fetchImpl: () => {
        throw new Error('fetch must not be called when FLOWAY_ADMIN_KEY is missing');
      },
    })).rejects.toThrow(/Missing FLOWAY_ADMIN_KEY/);

    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=http://127.0.0.1:8788\nFLOWAY_ADMIN_KEY=key-xyz\n');

    const calls: Array<{ method: string; url: string; adminKey: string | null; byteLength: number }> = [];
    let postCount = 0;
    const makeReport = (overrides: Record<string, unknown> = {}) => ({
      id: 'acme.upload-test',
      name: 'Acme Upload Upstream Plugin',
      version: '0.1.0',
      sha256: '0'.repeat(64),
      enabled: true,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      manifest: built.manifest,
      serverStatus: 'active',
      webStatus: 'compatible',
      status: 'active',
      inUse: [],
      diagnostics: [],
      ...overrides,
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      calls.push({ method, url, adminKey: headers.get('x-floway-admin-key'), byteLength: bodyBytes.byteLength });
      if (url.endsWith('/api/plugins')) {
        postCount += 1;
        return Response.json(makeReport(), { status: postCount === 1 ? 201 : 200 });
      }
      return Response.json(makeReport(), { status: 200 });
    };

    const dryRun = await uploadPluginArchive({ cwd: dir, env: {}, dryRun: true, fetchImpl });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.endpoint).toBe('http://127.0.0.1:8788/api/plugins/validate');

    const installed = await uploadPluginArchive({ cwd: dir, env: {}, fetchImpl });
    expect(installed.ok).toBe(true);
    expect(installed.statusCode).toBe(201);

    const updated = await uploadPluginArchive({ cwd: dir, env: {}, fetchImpl });
    expect(updated.ok).toBe(true);
    expect(updated.statusCode).toBe(200);
    expect(updated.endpoint).toBe('http://127.0.0.1:8788/api/plugins');

    expect(calls).toEqual([
      {
        method: 'POST',
        url: 'http://127.0.0.1:8788/api/plugins/validate',
        adminKey: 'key-xyz',
        byteLength: built.archiveBytes.byteLength,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:8788/api/plugins',
        adminKey: 'key-xyz',
        byteLength: built.archiveBytes.byteLength,
      },
      {
        method: 'POST',
        url: 'http://127.0.0.1:8788/api/plugins',
        adminKey: 'key-xyz',
        byteLength: built.archiveBytes.byteLength,
      },
    ]);

    // Both `--dry-run` and real upload return `ok: false` on `partial` or `incompatible` reports.
    for (const dryFlag of [true, false]) {
      const partialRes = await uploadPluginArchive({
        cwd: dir,
        env: {},
        dryRun: dryFlag,
        fetchImpl: async () => Response.json(makeReport({
          status: 'partial',
          webStatus: 'incompatible',
          diagnostics: [{
            side: 'web',
            severity: 'error',
            code: 'MISSING_HOST_SYMBOL',
            message: 'Missing web symbol',
          }],
        })),
      });
      expect(partialRes.ok).toBe(false);
      expect(partialRes.report?.status).toBe('partial');

      const incompatibleRes = await uploadPluginArchive({
        cwd: dir,
        env: {},
        dryRun: dryFlag,
        fetchImpl: async () => Response.json(makeReport({
          status: 'incompatible',
          serverStatus: 'incompatible',
          webStatus: 'incompatible',
        })),
      });
      expect(incompatibleRes.ok).toBe(false);
    }

    // Error responses preserve generic `PluginUsageRef` and diagnostics, and CLI formats them cleanly.
    const prevFetch = globalThis.fetch;
    const prevCwd = process.cwd();
    const stdout: string[] = [];
    const stderr: string[] = [];
    globalThis.fetch = async () => Response.json({
      error: 'Plugin contribution still in use',
      inUse: [{
        contributionType: 'upstreams',
        contributionId: 'acme.upload-test:acme-upload',
        resourceId: 'up_1',
        resourceName: 'Prod Acme',
      }],
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: 'Setup failed',
      }],
    }, { status: 409 });
    process.chdir(dir);
    try {
      const code = await runSdkCli(['upload'], {
        stdout: line => { stdout.push(line); },
        stderr: line => { stderr.push(line); },
      });
      expect(code).toBe(1);
      expect(stderr.join('\n')).toContain('Plugin contribution still in use');
      expect(stderr.join('\n')).toContain('Prod Acme (upstreams:acme.upload-test:acme-upload)');
      expect(stderr.join('\n')).toContain('[ERROR][server][SETUP_THROW] Setup failed');
    } finally {
      process.chdir(prevCwd);
      globalThis.fetch = prevFetch;
    }
  }, 30_000);
});
