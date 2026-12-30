import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseJsonc } from 'jsonc-parser';
import { describe, expect, test } from 'vitest';

import type { AssetsFetcher } from '../src/plugin-sdk-assets.ts';
import { serveCloudflareSpaFallback } from '../src/spa-fallback.ts';

const require = createRequire(import.meta.url);

describe('serveCloudflareSpaFallback', () => {
  test('serves SPA root document for unmatched non-gateway GET/HEAD routes and returns 404 no-store for missing assets, metadata, and traversals', async () => {
    const assetRequests: Array<{ url: string; method: string; ifNoneMatch: string | null }> = [];
    const assets: AssetsFetcher = {
      fetch: async input => {
        const req = input instanceof Request ? input : new Request(input);
        assetRequests.push({
          url: req.url,
          method: req.method,
          ifNoneMatch: req.headers.get('if-none-match'),
        });
        if (new URL(req.url).pathname === '/') {
          return new Response(req.method === 'HEAD' ? null : '<!doctype html><title>Floway</title>', {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'public, max-age=0, must-revalidate',
            },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    };

    const spa = await serveCloudflareSpaFallback(
      new Request('https://floway.test/dashboard/providers/upstreams/up_123?tab=options', {
        headers: { 'if-none-match': '"v1"' },
      }),
      assets,
    );
    expect(spa).not.toBeNull();
    expect(spa!.status).toBe(200);
    expect(spa!.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(spa!.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(await spa!.text()).toContain('<title>Floway</title>');

    const spaHead = await serveCloudflareSpaFallback(
      new Request('https://floway.test/dashboard/release-1.0', { method: 'HEAD' }),
      assets,
    );
    expect(spaHead!.status).toBe(200);
    expect(await spaHead!.text()).toBe('');

    expect(assetRequests).toEqual([
      { url: 'https://floway.test/', method: 'GET', ifNoneMatch: '"v1"' },
      { url: 'https://floway.test/', method: 'HEAD', ifNoneMatch: null },
    ]);

    for (const path of [
      '/assets/dashboard-providers-upstreams-edit-B7XbAeOH.js',
      '/assets',
      '/assets/',
      '/%61ssets/missing.js',
      '/assets/%2e%2e/assets/missing.js',
      '/_headers',
      '/_HEADERS',
      '/%5fheaders',
      '/./_headers',
      '/_redirects',
      '/%2e%2e%2foutside',
      '/%2e%2e%5coutside',
    ]) {
      const res = await serveCloudflareSpaFallback(new Request(`https://floway.test${path}`), assets);
      expect(res, path).not.toBeNull();
      expect(res!.status, path).toBe(404);
      expect(res!.headers.get('cache-control'), path).toBe('no-store');
    }

    const malformed = await serveCloudflareSpaFallback(new Request('https://floway.test/%ZZ'), assets);
    expect(malformed!.status).toBe(400);
    expect(malformed!.headers.get('cache-control')).toBe('no-store');

    for (const req of [
      new Request('https://floway.test/api/upstreams'),
      new Request('https://floway.test/%61pi/upstreams'),
      new Request('https://floway.test/v1/chat/completions'),
      new Request('https://floway.test/auth/login'),
      new Request('https://floway.test/favicon.ico'),
      new Request('https://floway.test/dashboard', { method: 'POST' }),
      new Request('https://floway.test/assets/missing.js', { method: 'DELETE' }),
    ]) {
      expect(await serveCloudflareSpaFallback(req, assets), `${req.method} ${req.url}`).toBeNull();
    }

    const missingBinding = await serveCloudflareSpaFallback(new Request('https://floway.test/dashboard'), undefined);
    expect(missingBinding!.status).toBe(503);
    expect(missingBinding!.headers.get('cache-control')).toBe('no-store');
  });

  test('under real Cloudflare Static Assets routing (workerd/Wrangler), existing /assets/* stay immutable while missing /assets/* return 404 no-store and SPA routes return 200 HTML', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'floway-cf-spa-fallback-'));
    try {
      const assetsDir = join(directory, 'dist');
      await mkdir(join(assetsDir, 'assets'), { recursive: true });
      await writeFile(join(assetsDir, 'index.html'), '<!doctype html><title>Floway</title>');
      await writeFile(join(assetsDir, 'assets', 'chunk-ok.js'), 'export const ok = true;\n');
      await copyFile(
        fileURLToPath(new URL('../../../web/app/public/_headers', import.meta.url)),
        join(assetsDir, '_headers'),
      );

      const workerEntry = join(directory, 'worker-entry.ts');
      const spaFallbackPath = fileURLToPath(new URL('../src/spa-fallback.ts', import.meta.url));
      await writeFile(workerEntry, `
import { serveCloudflareSpaFallback } from ${JSON.stringify(spaFallbackPath)};
let workerHits = 0;
export default {
  async fetch(req: Request, env: { ASSETS: { fetch: (input: RequestInfo | URL) => Promise<Response> } }) {
    workerHits += 1;
    const spa = await serveCloudflareSpaFallback(req, env.ASSETS);
    if (spa !== null) {
      const headers = new Headers(spa.headers);
      headers.set('x-worker-hits', String(workerHits));
      return new Response(spa.body, { status: spa.status, headers });
    }
    return new Response('gateway:' + new URL(req.url).pathname, {
      status: 200,
      headers: { 'x-worker-hits': String(workerHits) },
    });
  },
};
`);

      const wranglerConfig = parseJsonc(
        await readFile(new URL('../../../wrangler.example.jsonc', import.meta.url), 'utf8'),
      ) as {
        compatibility_date: string;
        compatibility_flags: string[];
        assets: {
          binding: string;
          html_handling: string;
          not_found_handling: string;
          run_worker_first: string[];
        };
      };

      const configPath = join(directory, 'wrangler.json');
      await writeFile(configPath, JSON.stringify({
        name: 'floway-spa-fallback-test',
        main: workerEntry,
        compatibility_date: wranglerConfig.compatibility_date,
        compatibility_flags: wranglerConfig.compatibility_flags,
        assets: {
          directory: assetsDir,
          binding: wranglerConfig.assets.binding,
          html_handling: wranglerConfig.assets.html_handling,
          not_found_handling: wranglerConfig.assets.not_found_handling,
          run_worker_first: wranglerConfig.assets.run_worker_first,
        },
      }));

      const { unstable_startWorker } = require('wrangler') as {
        unstable_startWorker: (options: Record<string, unknown>) => Promise<{
          ready: Promise<void>;
          fetch: (input: string, init?: RequestInit) => Promise<Response>;
          dispose: () => Promise<void>;
        }>;
      };
      const worker = await unstable_startWorker({
        config: configPath,
        dev: {
          server: { hostname: '127.0.0.1', port: 0 },
          inspector: false,
          liveReload: false,
          logLevel: 'error',
        },
      });

      try {
        await worker.ready;

        // Existing hashed asset: served directly by Static Assets with 1-year immutable lifetime and 0 Worker invocations.
        const existingAsset = await worker.fetch('http://floway.test/assets/chunk-ok.js');
        expect(existingAsset.status).toBe(200);
        expect(existingAsset.headers.get('content-type')).toContain('javascript');
        expect(existingAsset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(existingAsset.headers.get('x-worker-hits')).toBeNull();
        expect(await existingAsset.text()).toBe('export const ok = true;\n');

        // Missing hashed asset: reaches the Worker, returns 404 + no-store (never 200 text/html or immutable).
        const missingAsset = await worker.fetch('http://floway.test/assets/dashboard-providers-upstreams-edit-B7XbAeOH.js');
        expect(missingAsset.status).toBe(404);
        expect(missingAsset.headers.get('cache-control')).toBe('no-store');
        expect(missingAsset.headers.get('content-type') ?? '').not.toContain('text/html');
        expect(missingAsset.headers.get('x-worker-hits')).toBe('1');

        // Deep SPA route: reaches the Worker and serves the root HTML document directly (no 307 redirect to /).
        const spaPage = await worker.fetch('http://floway.test/dashboard/providers/upstreams/up_968c1957dda34b1b83de1e33');
        expect(spaPage.status).toBe(200);
        expect(spaPage.headers.get('content-type')).toContain('text/html');
        expect(spaPage.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
        expect(await spaPage.text()).toBe('<!doctype html><title>Floway</title>');

        // Metadata file is never leaked or replaced with SPA HTML.
        const headersFile = await worker.fetch('http://floway.test/_headers');
        expect(headersFile.status).toBe(404);
        expect(headersFile.headers.get('cache-control')).toBe('no-store');

        // Gateway route reaches the gateway handler directly.
        const gateway = await worker.fetch('http://floway.test/api/upstreams');
        expect(gateway.status).toBe(200);
        expect(await gateway.text()).toBe('gateway:/api/upstreams');
      } finally {
        await worker.dispose();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
});
