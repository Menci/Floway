import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { buildPluginArchive } from '../src/builder.ts';
import { loadFlowayEnv } from '../src/env.ts';
import { initPluginProject } from '../src/init.ts';
import { updatePluginSdk } from '../src/update-sdk.ts';
import { uploadPluginArchive } from '../src/upload.ts';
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

describe('loadFlowayEnv', () => {
  test('reads FLOWAY_URL and FLOWAY_ADMIN_KEY from .env and applies explicit overrides', () => {
    const dir = makeTempDir('floway-env-');
    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=http://127.0.0.1:9999/\nFLOWAY_ADMIN_KEY=secret-from-dotenv\n', 'utf8');

    const fromDotEnv = loadFlowayEnv({ cwd: dir, env: {} });
    expect(fromDotEnv).toEqual({
      url: 'http://127.0.0.1:9999',
      adminKey: 'secret-from-dotenv',
    });

    const overridden = loadFlowayEnv({
      cwd: dir,
      env: { FLOWAY_URL: 'https://env.example.com/', FLOWAY_ADMIN_KEY: 'from-env' },
      url: 'https://cli.example.com///',
    });
    expect(overridden).toEqual({
      url: 'https://cli.example.com',
      adminKey: 'from-env',
    });

    const emptyDir = makeTempDir('floway-env-empty-');
    expect(() => loadFlowayEnv({ cwd: emptyDir, env: {} })).toThrow(/Missing FLOWAY_URL/);
    expect(loadFlowayEnv({ cwd: emptyDir, env: { FLOWAY_URL: 'http://127.0.0.1:8788' } })).toEqual({
      url: 'http://127.0.0.1:8788',
      adminKey: '',
    });
  });
});

describe('updatePluginSdk', () => {
  test('downloads tarball, verifies SHA-256, cleans stale tarballs, updates package.json, syncs SKILL.md, diffs ABI, and runs typecheck', async () => {
    const dir = makeTempDir('floway-update-sdk-');
    mkdirSync(join(dir, '.floway'), { recursive: true });
    mkdirSync(join(dir, '.agents/skills/floway-plugin'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/@floway-dev/plugin-sdk'), { recursive: true });

    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=https://floway.example.com\nFLOWAY_ADMIN_KEY=admin-123\n');
    writeFileSync(join(dir, '.floway/floway-plugin-sdk-00000000-11111111.tgz'), 'old-tarball');
    writeFileSync(join(dir, '.agents/skills/floway-plugin/SKILL.md'), '# Old Skill\n');
    writeFileSync(
      join(dir, 'node_modules/@floway-dev/plugin-sdk/host-compat.json'),
      JSON.stringify({ hostContractEpoch: 1, packages: { '@floway-dev/upstream': { oldFn: 'aaaaaaaaaa' } } }),
    );
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-plugin',
        private: true,
        devDependencies: { '@floway-dev/plugin-sdk': 'file:./.floway/floway-plugin-sdk-00000000-11111111.tgz' },
      }, null, 2),
    );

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

    const commands: string[] = [];
    const result = await updatePluginSdk({
      cwd: dir,
      env: {},
      fetchImpl,
      runCommand: (command, args) => {
        commands.push(`${command} ${args.join(' ')}`);
        if (args[0] === 'install') {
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
    expect(result.skillUpdated).toBe(true);
    expect(result.typecheckRan).toBe(true);
    expect(result.typecheckOk).toBe(true);
    expect(result.compatDiff?.epochChanged).toEqual({ from: 1, to: 2 });
    expect(existsSync(join(dir, '.floway/floway-plugin-sdk-00000000-11111111.tgz'))).toBe(false);
    expect(existsSync(join(dir, `.floway/${newFilename}`))).toBe(true);
    expect(readFileSync(join(dir, '.agents/skills/floway-plugin/SKILL.md'), 'utf8')).toBe('# Updated Skill\n');
    expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).devDependencies['@floway-dev/plugin-sdk']).toBe(
      `file:./.floway/${newFilename}`,
    );
    expect(commands).toEqual(['pnpm install --ignore-scripts', 'pnpm exec tsc --noEmit']);
    expect(requests).toEqual([
      { url: 'https://floway.example.com/api/plugins/sdk/meta.json', adminKey: 'admin-123' },
      { url: `https://floway.example.com/api/plugins/sdk/tarballs/${newFilename}`, adminKey: 'admin-123' },
    ]);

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
  });

  test('rejects corrupted tarball downloads on SHA-256 mismatch', async () => {
    const dir = makeTempDir('floway-update-sdk-bad-sha-');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', devDependencies: {} }));

    await expect(updatePluginSdk({
      cwd: dir,
      url: 'https://floway.example.com',
      adminKey: 'admin-123',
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
  test('supports auto-discovery, --dry-run, install, --upgrade, and error diagnostics', async () => {
    const dir = makeTempDir('floway-upload-');
    initPluginProject(dir, { id: 'acme.upload-test', kind: 'acme-upload', displayName: 'Acme Upload' });
    writeFileSync(join(dir, '.env'), 'FLOWAY_URL=http://127.0.0.1:8788\nFLOWAY_ADMIN_KEY=key-xyz\n');
    const built = await buildPluginArchive({
      configPath: join(dir, 'floway.plugin.ts'),
      outDir: join(dir, 'dist'),
    });

    const calls: Array<{ method: string; url: string; adminKey: string | null; byteLength: number }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array();
      calls.push({ method, url, adminKey: headers.get('x-floway-admin-key'), byteLength: bodyBytes.byteLength });
      return Response.json({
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
        overridesBuiltins: [],
        inUse: [],
        brokenContributions: [],
        diagnostics: [],
      }, { status: method === 'POST' && url.endsWith('/api/plugins') ? 201 : 200 });
    };

    const dryRun = await uploadPluginArchive({ cwd: dir, env: {}, dryRun: true, fetchImpl });
    expect(dryRun.ok).toBe(true);
    expect(dryRun.endpoint).toBe('http://127.0.0.1:8788/api/plugins/validate');

    const installed = await uploadPluginArchive({ cwd: dir, env: {}, fetchImpl });
    expect(installed.ok).toBe(true);
    expect(installed.statusCode).toBe(201);

    const upgraded = await uploadPluginArchive({ cwd: dir, env: {}, upgrade: true, fetchImpl });
    expect(upgraded.ok).toBe(true);
    expect(upgraded.endpoint).toBe('http://127.0.0.1:8788/api/plugins/acme.upload-test');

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
        method: 'PUT',
        url: 'http://127.0.0.1:8788/api/plugins/acme.upload-test',
        adminKey: 'key-xyz',
        byteLength: built.archiveBytes.byteLength,
      },
    ]);

    const conflict = await uploadPluginArchive({
      cwd: dir,
      env: {},
      fetchImpl: async () => Response.json({
        error: 'Plugin already exists',
        diagnostics: [{ side: 'server', severity: 'error', code: 'MANIFEST_INVALID', message: 'Duplicate id' }],
      }, { status: 409 }),
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.error).toBe('Plugin already exists');
    expect(conflict.diagnostics).toHaveLength(1);
  }, 30_000);
});
