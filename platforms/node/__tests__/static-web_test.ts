import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

import { afterEach, expect, test } from 'vitest';

import { createNodeFetchHandler, nodeWebDistDir, STATIC_ASSET_CACHE_CONTROL } from '../src/static-web.ts';

const directories: string[] = [];

const makeDist = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'floway-node-web-'));
  directories.push(dir);
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>Floway</title>');
  await writeFile(join(dir, 'app.js'), 'console.log("app")');
  await writeFile(join(dir, 'assets', 'font.ttf'), 'font');
  await writeFile(join(dir, 'LICENSE'), 'MIT License');
  await writeFile(join(dir, 'robots.txt'), 'User-agent: *');
  return dir;
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

test('serves static assets and falls back to the SPA for a dashboard route', async () => {
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: await makeDist() });

  const asset = await fetch(new Request('http://floway.test/app.js'));
  expect(asset.status).toBe(200);
  expect(asset.headers.get('content-type')).toContain('text/javascript');
  expect(await asset.text()).toBe('console.log("app")');

  const page = await fetch(new Request('http://floway.test/dashboard/upstreams'));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<title>Floway</title>');
});

test('preserves static content types and supports conditional revalidation', async () => {
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: await makeDist() });

  const font = await fetch(new Request('http://floway.test/assets/font.ttf'));
  expect(font.headers.get('content-type')).toBe('font/ttf');
  expect(font.headers.get('cache-control')).toBe(STATIC_ASSET_CACHE_CONTROL);
  expect(await font.text()).toBe('font');

  const robots = await fetch(new Request('http://floway.test/robots.txt'));
  expect(robots.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(robots.headers.get('cache-control')).toBe('no-cache');
  expect(robots.headers.get('etag')).toBeTruthy();
  expect(robots.headers.get('last-modified')).toBeTruthy();

  const notModified = await fetch(new Request('http://floway.test/robots.txt', {
    headers: { 'if-none-match': robots.headers.get('etag')! },
  }));
  expect(notModified.status).toBe(304);
  expect(await notModified.text()).toBe('');

  const head = await fetch(new Request('http://floway.test/robots.txt', { method: 'HEAD' }));
  expect(head.status).toBe(200);
  expect(head.headers.get('content-length')).toBe(String('User-agent: *'.length));
  expect(await head.text()).toBe('');

  const license = await fetch(new Request('http://floway.test/LICENSE'));
  expect(license.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(await license.text()).toBe('MIT License');
});

test('preserves gateway 404s and never falls back for missing assets', async () => {
  const fetch = createNodeFetchHandler(async () => new Response('gateway 404', { status: 404 }), { distDir: await makeDist() });

  const api = await fetch(new Request('http://floway.test/api/not-a-route'));
  expect(api.status).toBe(404);
  expect(await api.text()).toBe('gateway 404');

  const apiRoot = await fetch(new Request('http://floway.test/api'));
  expect(apiRoot.status).toBe(404);
  expect(await apiRoot.text()).toBe('gateway 404');

  const favicon = await fetch(new Request('http://floway.test/favicon.ico'));
  expect(favicon.status).toBe(404);
  expect(await favicon.text()).toBe('gateway 404');

  const asset = await fetch(new Request('http://floway.test/assets/missing.js'));
  expect(asset.status).toBe(404);
  expect(asset.headers.get('cache-control')).toBe('no-store');

  const dottedRoute = await fetch(new Request('http://floway.test/dashboard/release-1.0'));
  expect(dottedRoute.status).toBe(200);
  expect(await dottedRoute.text()).toContain('<title>Floway</title>');

  const traversal = await fetch(new Request('http://floway.test/%2e%2e%2foutside'));
  expect(traversal.status).toBe(404);
  expect(traversal.headers.get('cache-control')).toBe('no-store');
});

test('blocks Cloudflare metadata files at root with 404 and no SPA fallback', async () => {
  const dir = await makeDist();
  await writeFile(join(dir, '_headers'), '/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n');
  await writeFile(join(dir, '_redirects'), '/old /new 301\n');
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  for (const path of ['/_headers', '/_HEADERS', '/%5fheaders', '/./_headers', '/_redirects']) {
    const response = await fetch(new Request(`http://floway.test${path}`));
    expect(response.status, path).toBe(404);
    expect(response.headers.get('cache-control'), path).toBe('no-store');
    expect(await response.text(), path).toBe('Not found');
  }
});

test('negotiates Brotli and Gzip compression, honors q=0 exclusions, and sets Vary', async () => {
  const dir = await makeDist();
  const bundleSource = `export const message = ${JSON.stringify('Floway static asset '.repeat(200))};\n`;
  await writeFile(join(dir, 'assets', 'bundle.js'), bundleSource);
  await writeFile(join(dir, 'assets', 'bundle.js.map'), JSON.stringify({ version: 3, sources: Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`) }));
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  const brResponse = await fetch(new Request('http://floway.test/assets/bundle.js', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(brResponse.status).toBe(200);
  expect(brResponse.headers.get('content-encoding')).toBe('br');
  expect(brResponse.headers.get('vary')).toBe('Accept-Encoding');
  expect(brResponse.headers.get('cache-control')).toBe(STATIC_ASSET_CACHE_CONTROL);
  const brBytes = new Uint8Array(await brResponse.arrayBuffer());
  expect(brResponse.headers.get('content-length')).toBe(String(brBytes.byteLength));
  expect(brotliDecompressSync(brBytes).toString('utf8')).toBe(bundleSource);

  // Repeat request verifies cached compressed bytes remain intact across responses.
  const cachedBr = await fetch(new Request('http://floway.test/assets/bundle.js', {
    headers: { 'accept-encoding': 'gzip, br' },
  }));
  expect(cachedBr.headers.get('content-encoding')).toBe('br');
  expect(cachedBr.headers.get('content-length')).toBe(String(brBytes.byteLength));
  expect(brotliDecompressSync(new Uint8Array(await cachedBr.arrayBuffer())).toString('utf8')).toBe(bundleSource);

  const gzipResponse = await fetch(new Request('http://floway.test/assets/bundle.js', {
    headers: { 'accept-encoding': 'gzip' },
  }));
  expect(gzipResponse.status).toBe(200);
  expect(gzipResponse.headers.get('content-encoding')).toBe('gzip');
  expect(gzipResponse.headers.get('vary')).toBe('Accept-Encoding');
  const gzipBytes = new Uint8Array(await gzipResponse.arrayBuffer());
  expect(gzipResponse.headers.get('content-length')).toBe(String(gzipBytes.byteLength));
  expect(gunzipSync(gzipBytes).toString('utf8')).toBe(bundleSource);

  const excludedBr = await fetch(new Request('http://floway.test/assets/bundle.js', {
    headers: { 'accept-encoding': 'br;q=0, gzip' },
  }));
  expect(excludedBr.headers.get('content-encoding')).toBe('gzip');
  expect(excludedBr.headers.get('vary')).toBe('Accept-Encoding');
  expect(gunzipSync(new Uint8Array(await excludedBr.arrayBuffer())).toString('utf8')).toBe(bundleSource);

  const identity = await fetch(new Request('http://floway.test/assets/bundle.js', {
    headers: { 'accept-encoding': 'identity' },
  }));
  expect(identity.headers.get('content-encoding')).toBeNull();
  expect(identity.headers.get('vary')).toBe('Accept-Encoding');
  expect(identity.headers.get('content-length')).toBe(String(Buffer.byteLength(bundleSource)));
  expect(await identity.text()).toBe(bundleSource);

  const sourceMap = await fetch(new Request('http://floway.test/assets/bundle.js.map', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(sourceMap.headers.get('content-type')).toBe('application/json; charset=utf-8');
  expect(sourceMap.headers.get('content-encoding')).toBe('br');
  expect(sourceMap.headers.get('vary')).toBe('Accept-Encoding');
});

test('skips compression for already-compressed formats and tiny files', async () => {
  const dir = await makeDist();
  const fontBytes = Buffer.alloc(4096, 0x57);
  const pngBytes = Buffer.alloc(4096, 0x89);
  await writeFile(join(dir, 'assets', 'ui.woff2'), fontBytes);
  await writeFile(join(dir, 'assets', 'logo.png'), pngBytes);
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  for (const [path, expectedBytes, expectedType] of [
    ['/assets/ui.woff2', fontBytes, 'font/woff2'],
    ['/assets/logo.png', pngBytes, 'image/png'],
  ] as const) {
    const response = await fetch(new Request(`http://floway.test${path}`, {
      headers: { 'accept-encoding': 'br, gzip' },
    }));
    expect(response.status, path).toBe(200);
    expect(response.headers.get('content-type'), path).toBe(expectedType);
    expect(response.headers.get('content-encoding'), path).toBeNull();
    expect(response.headers.get('vary'), path).toBeNull();
    expect(response.headers.get('content-length'), path).toBe(String(expectedBytes.byteLength));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expectedBytes);
  }

  const tinyJs = await fetch(new Request('http://floway.test/app.js', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(tinyJs.headers.get('content-encoding')).toBeNull();
  expect(await tinyJs.text()).toBe('console.log("app")');
});

test('varies ETag per content encoding so If-None-Match revalidates accurately', async () => {
  const dir = await makeDist();
  const payload = `/* Floway stylesheet */\n${'.panel { color: inherit; }\n'.repeat(120)}`;
  await writeFile(join(dir, 'assets', 'app.css'), payload);
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  const brResponse = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  const brEtag = brResponse.headers.get('etag')!;
  expect(brEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+-br"$/);

  const gzipResponse = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'gzip' },
  }));
  const gzipEtag = gzipResponse.headers.get('etag')!;
  expect(gzipEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+-gzip"$/);
  expect(gzipEtag).not.toBe(brEtag);

  const rawResponse = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'identity' },
  }));
  const rawEtag = rawResponse.headers.get('etag')!;
  expect(rawEtag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

  const brNotModified = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'br, gzip', 'if-none-match': brEtag },
  }));
  expect(brNotModified.status).toBe(304);
  expect(brNotModified.headers.get('etag')).toBe(brEtag);
  expect(brNotModified.headers.get('vary')).toBe('Accept-Encoding');
  expect(brNotModified.headers.get('content-encoding')).toBe('br');
  expect(await brNotModified.text()).toBe('');

  const crossEncoding = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'gzip', 'if-none-match': brEtag },
  }));
  expect(crossEncoding.status).toBe(200);
  expect(crossEncoding.headers.get('content-encoding')).toBe('gzip');
  expect(crossEncoding.headers.get('etag')).toBe(gzipEtag);
  expect(gunzipSync(new Uint8Array(await crossEncoding.arrayBuffer())).toString('utf8')).toBe(payload);

  const crossIdentity = await fetch(new Request('http://floway.test/assets/app.css', {
    headers: { 'accept-encoding': 'identity', 'if-none-match': brEtag },
  }));
  expect(crossIdentity.status).toBe(200);
  expect(crossIdentity.headers.get('content-encoding')).toBeNull();
  expect(crossIdentity.headers.get('etag')).toBe(rawEtag);
  expect(await crossIdentity.text()).toBe(payload);
});

test('serves HEAD headers without body and refreshes cached SPA index when modified', async () => {
  const dir = await makeDist();
  const initialHtml = `<!doctype html><title>Floway v1</title>${'<!-- pad -->'.repeat(120)}`;
  const indexPath = join(dir, 'index.html');
  await writeFile(indexPath, initialHtml);
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  const head = await fetch(new Request('http://floway.test/dashboard', {
    method: 'HEAD',
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(head.status).toBe(200);
  expect(head.headers.get('content-encoding')).toBe('br');
  expect(head.headers.get('vary')).toBe('Accept-Encoding');
  expect(head.headers.get('cache-control')).toBe('no-cache');
  expect(head.headers.get('etag')).toMatch(/-br"$/);
  const headLength = Number(head.headers.get('content-length'));
  expect(headLength).toBeGreaterThan(0);
  expect((await head.arrayBuffer()).byteLength).toBe(0);

  const get = await fetch(new Request('http://floway.test/dashboard', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  const body = new Uint8Array(await get.arrayBuffer());
  expect(body.byteLength).toBe(headLength);
  expect(brotliDecompressSync(body).toString('utf8')).toBe(initialHtml);

  const updatedHtml = `<!doctype html><title>Floway v2</title>${'<!-- pad -->'.repeat(120)}`;
  await writeFile(indexPath, updatedHtml);
  const futureTime = new Date(Date.now() + 5_000);
  await utimes(indexPath, futureTime, futureTime);

  const refreshed = await fetch(new Request('http://floway.test/dashboard', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(brotliDecompressSync(new Uint8Array(await refreshed.arrayBuffer())).toString('utf8')).toBe(updatedHtml);
});

test('streams compression for large uncached files without buffering into the cache', async () => {
  const dir = await makeDist();
  const largePayload = `${'{"source":"app.ts","mappings":"AAAA;AACA"}\n'.repeat(130_000)}`;
  expect(Buffer.byteLength(largePayload)).toBeGreaterThan(5 * 1024 * 1024);
  await writeFile(join(dir, 'assets', 'large.js.map'), largePayload);
  const fetch = createNodeFetchHandler(async () => new Response('gateway'), { distDir: dir });

  const head = await fetch(new Request('http://floway.test/assets/large.js.map', {
    method: 'HEAD',
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(head.status).toBe(200);
  expect(head.headers.get('content-encoding')).toBe('br');
  expect(head.headers.get('vary')).toBe('Accept-Encoding');
  expect(head.headers.get('content-length')).toBeNull();
  expect((await head.arrayBuffer()).byteLength).toBe(0);

  const brStream = await fetch(new Request('http://floway.test/assets/large.js.map', {
    headers: { 'accept-encoding': 'br, gzip' },
  }));
  expect(brStream.status).toBe(200);
  expect(brStream.headers.get('content-encoding')).toBe('br');
  expect(brStream.headers.get('vary')).toBe('Accept-Encoding');
  expect(brStream.headers.get('content-length')).toBeNull();
  expect(brotliDecompressSync(new Uint8Array(await brStream.arrayBuffer())).toString('utf8')).toBe(largePayload);

  const gzipStream = await fetch(new Request('http://floway.test/assets/large.js.map', {
    headers: { 'accept-encoding': 'gzip' },
  }));
  expect(gzipStream.status).toBe(200);
  expect(gzipStream.headers.get('content-encoding')).toBe('gzip');
  expect(gzipStream.headers.get('content-length')).toBeNull();
  expect(gunzipSync(new Uint8Array(await gzipStream.arrayBuffer())).toString('utf8')).toBe(largePayload);
});

test('resolves the default web dist directory to the workspace web/app/dist/client output', () => {
  expect(resolve(nodeWebDistDir({}))).toBe(resolve(import.meta.dirname, '../../../web/app/dist/client'));
});
