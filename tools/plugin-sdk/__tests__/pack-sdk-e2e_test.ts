import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, test } from 'vitest';

import { checkPluginArchive } from '../src/checker.ts';
import { packSdkDistribution } from '../src/pack-sdk.ts';
import { isValidPluginSdkTarballFilename } from '@floway-dev/gateway-plugins-shared';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const INSTALLED_TS_VERSION = (JSON.parse(
  readFileSync(resolve(REPO_ROOT, 'node_modules/typescript/package.json'), 'utf8'),
) as { version: string }).version;

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const readBody = (req: IncomingMessage): Promise<Uint8Array> =>
  new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolveBody(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('packSdkDistribution end-to-end workflow', () => {
  test('produces deterministic tarballs and runs init -> typecheck -> build -> check -> upload -> update-sdk outside the repo', async () => {
    const sdkOut1 = makeTempDir('floway-sdk-out-1-');
    const sdkOut2 = makeTempDir('floway-sdk-out-2-');
    const fixedTimestamp = '2026-12-18T12:00:00.000Z';

    const packed1 = await packSdkDistribution({
      outDir: sdkOut1,
      commit: '1111aaaa2222bbbb',
      generatedAt: fixedTimestamp,
    });
    const packed2 = await packSdkDistribution({
      outDir: sdkOut2,
      commit: '1111aaaa2222bbbb',
      generatedAt: fixedTimestamp,
    });

    expect(packed1.meta.sha256).toBe(packed2.meta.sha256);
    expect(packed1.meta.filename).toBe(packed2.meta.filename);
    expect(existsSync(packed1.metaPath)).toBe(true);
    expect(existsSync(packed1.skillPath)).toBe(true);
    expect(existsSync(packed1.tarballPath)).toBe(true);

    let activeSdkDir = sdkOut1;
    const adminKey = 'e2e-admin-secret';
    const installedPlugins = new Map<string, { version: string; sha256: string }>();
    const serverRequests: string[] = [];

    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      serverRequests.push(`${req.method} ${url.pathname}`);

      if (req.method === 'GET' && url.pathname === '/api/plugins/sdk/meta.json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(readFileSync(join(activeSdkDir, 'meta.json')));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/plugins/sdk/tarballs/')) {
        const filename = decodeURIComponent(url.pathname.slice('/api/plugins/sdk/tarballs/'.length));
        const filePath = join(activeSdkDir, 'tarballs', filename);
        if (!isValidPluginSdkTarballFilename(filename) || !existsSync(filePath)) {
          sendJson(res, 404, { error: 'Not Found' });
          return;
        }
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(readFileSync(filePath));
        return;
      }

      if (req.headers['x-floway-admin-key'] !== adminKey) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (
        (req.method === 'POST' && (url.pathname === '/api/plugins/validate' || url.pathname === '/api/plugins'))
        || (req.method === 'PUT' && url.pathname.startsWith('/api/plugins/'))
      ) {
        const bytes = await readBody(req);
        const checked = checkPluginArchive(bytes);
        if (!checked.ok || checked.manifest === null) {
          sendJson(res, 400, {
            error: checked.errors.join('; ') || 'Invalid plugin archive',
            diagnostics: checked.diagnostics,
          });
          return;
        }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const manifest = checked.manifest;
        if (req.method === 'POST' && url.pathname === '/api/plugins') {
          installedPlugins.set(manifest.id, { version: manifest.version, sha256 });
        } else if (req.method === 'PUT') {
          const targetId = decodeURIComponent(url.pathname.slice('/api/plugins/'.length));
          if (targetId !== manifest.id) {
            sendJson(res, 400, { error: `Manifest id "${manifest.id}" does not match "${targetId}".` });
            return;
          }
          installedPlugins.set(manifest.id, { version: manifest.version, sha256 });
        }
        sendJson(res, req.method === 'POST' && url.pathname === '/api/plugins' ? 201 : 200, {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          sha256,
          enabled: true,
          createdAt: fixedTimestamp,
          updatedAt: fixedTimestamp,
          manifest,
          serverStatus: 'active',
          webStatus: 'compatible',
          status: 'active',
          overridesBuiltins: [],
          inUse: [],
          brokenContributions: [],
          diagnostics: [],
        });
        return;
      }

      sendJson(res, 404, { error: `Unhandled ${req.method} ${url.pathname}` });
    };

    const server = createServer((req, res) => {
      void handleRequest(req, res).catch(error => {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      });
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const pluginDir = join(makeTempDir('floway-standalone-plugin-'), 'acme-e2e');
      mkdirSync(join(pluginDir, '.floway'), { recursive: true });

      const localTarballRel = `./.floway/${packed1.meta.filename}`;
      copyFileSync(packed1.tarballPath, join(pluginDir, localTarballRel));
      writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'bootstrap', private: true, type: 'module' }));

      const run = async (cmd: string, args: readonly string[]): Promise<string> => {
        const { stdout } = await execFileAsync(cmd, [...args], {
          cwd: pluginDir,
          encoding: 'utf8',
        });
        return stdout;
      };

      await run('pnpm', ['add', '-D', `file:${localTarballRel}`, `typescript@${INSTALLED_TS_VERSION}`, '--prefer-offline', '--ignore-scripts']);

      await run('pnpm', [
        'exec',
        'floway-plugin',
        'init',
        '.',
        '--id',
        'acme.e2e',
        '--kind',
        'acme-e2e',
        '--display-name',
        'Acme E2E',
        '--sdk-tarball',
        `file:${localTarballRel}`,
        '--force',
      ]);
      writeFileSync(join(pluginDir, '.env'), `FLOWAY_URL=${baseUrl}\nFLOWAY_ADMIN_KEY=${adminKey}\n`, 'utf8');

      await run('pnpm', ['exec', 'tsc', '--noEmit']);
      await run('pnpm', ['exec', 'floway-plugin', 'build']);
      await run('pnpm', ['exec', 'floway-plugin', 'check', './dist/acme.e2e-0.1.0.flwplg']);
      await run('pnpm', ['exec', 'floway-plugin', 'upload', '--dry-run']);
      await run('pnpm', ['exec', 'floway-plugin', 'upload']);
      expect(installedPlugins.get('acme.e2e')?.version).toBe('0.1.0');
      await run('pnpm', ['exec', 'floway-plugin', 'upload', '--upgrade']);

      const sdkOut3 = makeTempDir('floway-sdk-out-3-');
      const packed3 = await packSdkDistribution({
        outDir: sdkOut3,
        commit: '9999888877776666',
        generatedAt: fixedTimestamp,
      });
      activeSdkDir = sdkOut3;

      await run('pnpm', ['exec', 'floway-plugin', 'update-sdk']);
      expect(existsSync(join(pluginDir, '.floway', packed1.meta.filename))).toBe(false);
      expect(existsSync(join(pluginDir, '.floway', packed3.meta.filename))).toBe(true);
      expect(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).devDependencies['@floway-dev/plugin-sdk']).toBe(
        `file:./.floway/${packed3.meta.filename}`,
      );

      expect(serverRequests).toContain('POST /api/plugins/validate');
      expect(serverRequests).toContain('POST /api/plugins');
      expect(serverRequests).toContain('PUT /api/plugins/acme.e2e');
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  }, 60_000);
});
