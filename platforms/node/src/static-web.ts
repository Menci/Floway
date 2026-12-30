import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from 'node:zlib';

import type { ExecutionContext } from 'hono';

import { isGatewayPath } from '@floway-dev/gateway-contracts';
import { negotiateContentEncoding } from '@floway-dev/gateway-runtime';

type FetchHandler = (request: Request, env?: object, executionCtx?: ExecutionContext) => Promise<Response> | Response;

export const STATIC_ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export { isGatewayPath };

const MIN_COMPRESS_BYTES = 1024;
const MAX_CACHEABLE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_COMPRESSED_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_COMPRESSED_CACHE_ENTRIES = 512;

// Quality 5 balances compression ratio and encode latency for on-the-fly
// static asset compression; quality 11 (Brotli's default) is tuned for offline
// pre-compression.
const BROTLI_STATIC_QUALITY = 5;
const MAX_BROTLI_SIZE_HINT = 0xffff_ffff;

const STATIC_CONTENT_ENCODINGS = ['br', 'gzip'] as const;
type StaticContentEncoding = (typeof STATIC_CONTENT_ENCODINGS)[number];

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// Cloudflare Workers Static Assets / Pages treat root `_headers` and
// `_redirects` as deployment metadata and never serve them publicly:
// https://developers.cloudflare.com/workers/static-assets/headers/
// https://developers.cloudflare.com/workers/static-assets/redirects/
const BLOCKED_METADATA_FILES = new Set(['_headers', '_redirects']);

interface StaticFileType {
  readonly contentType: string;
  readonly compressible: boolean;
}

const STATIC_FILE_TYPES: Record<string, StaticFileType> = {
  '.css': { contentType: 'text/css; charset=utf-8', compressible: true },
  '.html': { contentType: 'text/html; charset=utf-8', compressible: true },
  '.ico': { contentType: 'image/x-icon', compressible: false },
  '.js': { contentType: 'text/javascript; charset=utf-8', compressible: true },
  '.json': { contentType: 'application/json; charset=utf-8', compressible: true },
  '.map': { contentType: 'application/json; charset=utf-8', compressible: true },
  '.png': { contentType: 'image/png', compressible: false },
  '.svg': { contentType: 'image/svg+xml', compressible: true },
  '.ttf': { contentType: 'font/ttf', compressible: true },
  '.txt': { contentType: 'text/plain; charset=utf-8', compressible: true },
  '.webp': { contentType: 'image/webp', compressible: false },
  '.woff': { contentType: 'font/woff', compressible: false },
  '.woff2': { contentType: 'font/woff2', compressible: false },
};

const TEXT_PLAIN_FILE_TYPE: StaticFileType = { contentType: 'text/plain; charset=utf-8', compressible: true };
const OCTET_STREAM_FILE_TYPE: StaticFileType = { contentType: 'application/octet-stream', compressible: false };

const fileTypeFor = (path: string): StaticFileType =>
  basename(path) === 'LICENSE'
    ? TEXT_PLAIN_FILE_TYPE
    : STATIC_FILE_TYPES[extname(path).toLowerCase()] ?? OCTET_STREAM_FILE_TYPE;

// React Router emits browser assets into dist/client. The sibling dist/server
// tree is build-time machinery, not a browser-served application.
const defaultNodeWebDistDir = (): string =>
  fileURLToPath(new URL('../../../web/app/dist/client/', import.meta.url));

const isStaticAssetPath = (pathname: string): boolean =>
  pathname.startsWith('/assets/');

const isStaticAssetRelativePath = (relativePath: string): boolean =>
  relativePath.startsWith('assets/') || relativePath.startsWith('assets\\');

const isBlockedMetadataPath = (relativePath: string): boolean =>
  BLOCKED_METADATA_FILES.has(relativePath.toLowerCase());

const negotiateStaticEncoding = (acceptEncoding: string | null): StaticContentEncoding | null => {
  const negotiated = negotiateContentEncoding(acceptEncoding, STATIC_CONTENT_ENCODINGS);
  return negotiated === 'br' || negotiated === 'gzip' ? negotiated : null;
};

// Vary the entity-tag by selected content coding so conditional revalidation
// never conflates compressed and uncompressed representations:
// https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3.3
const etagFor = (size: number, modifiedMs: number, encoding: StaticContentEncoding | null): string => {
  const suffix = encoding ? `-${encoding}` : '';
  return `W/"${size.toString(16)}-${Math.trunc(modifiedMs).toString(16)}${suffix}"`;
};

const etagMatches = (condition: string, etag: string): boolean =>
  condition.split(',').some(candidate => {
    const normalized = candidate.trim();
    return normalized === '*' || normalized.replace(/^W\//, '') === etag.replace(/^W\//, '');
  });

const isNotModified = (headers: Headers, etag: string, modifiedMs: number): boolean => {
  const ifNoneMatch = headers.get('if-none-match');
  if (ifNoneMatch !== null) return etagMatches(ifNoneMatch, etag);

  const ifModifiedSince = headers.get('if-modified-since');
  if (ifModifiedSince === null) return false;
  const modifiedSince = Date.parse(ifModifiedSince);
  return Number.isFinite(modifiedSince) && Math.floor(modifiedMs / 1_000) * 1_000 <= modifiedSince;
};

const brotliOptions = (size: number) => ({
  params: {
    [constants.BROTLI_PARAM_QUALITY]: BROTLI_STATIC_QUALITY,
    ...(size <= MAX_BROTLI_SIZE_HINT ? { [constants.BROTLI_PARAM_SIZE_HINT]: size } : {}),
  },
});

// Copy buffers backed by Node's shared pool slab into an exact-sized
// ArrayBuffer so cached entries never pin a larger slab in memory.
const toCompactBytes = (buffer: Buffer): Uint8Array<ArrayBuffer> => {
  if (buffer.buffer instanceof ArrayBuffer && buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength) {
    return new Uint8Array(buffer.buffer, 0, buffer.byteLength);
  }
  const copy = new Uint8Array(buffer.byteLength);
  copy.set(buffer);
  return copy;
};

const compressBuffer = async (raw: Buffer, encoding: StaticContentEncoding): Promise<Uint8Array<ArrayBuffer>> => {
  const compressed = encoding === 'br'
    ? await brotliCompressAsync(raw, brotliOptions(raw.byteLength))
    : await gzipAsync(raw);
  return toCompactBytes(compressed);
};

const createCompressedFileStream = (
  path: string,
  size: number,
  encoding: StaticContentEncoding,
): ReadableStream<Uint8Array> => {
  const source = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
  const compressor = encoding === 'br'
    ? createBrotliCompress(brotliOptions(size))
    : createGzip();
  const transform = Duplex.toWeb(compressor) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  return source.pipeThrough(transform);
};

class CompressedAssetCache {
  private readonly entries = new Map<string, Uint8Array<ArrayBuffer>>();
  private readonly inFlight = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  private totalBytes = 0;

  get(key: string): Uint8Array<ArrayBuffer> | null {
    const value = this.entries.get(key);
    if (value === undefined) return null;
    // Refresh insertion order so active entries stay hot under LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: Uint8Array<ArrayBuffer>): void {
    const size = value.byteLength;
    if (size > MAX_COMPRESSED_CACHE_BYTES) return;

    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(key);
    }

    while (this.entries.size >= MAX_COMPRESSED_CACHE_ENTRIES || this.totalBytes + size > MAX_COMPRESSED_CACHE_BYTES) {
      const oldest = this.entries.entries().next().value;
      if (oldest === undefined) break;
      const [oldestKey, oldestValue] = oldest;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestValue.byteLength;
    }

    this.entries.set(key, value);
    this.totalBytes += size;
  }

  async getOrCompress(
    key: string,
    path: string,
    encoding: StaticContentEncoding,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const cached = this.get(key);
    if (cached !== null) return cached;

    const pending = this.inFlight.get(key);
    if (pending !== undefined) return await pending;

    const task = (async () => {
      const raw = await readFile(path);
      const compressed = await compressBuffer(raw, encoding);
      this.set(key, compressed);
      return compressed;
    })();

    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(key);
    }
  }
}

const responseFromFile = async (
  path: string,
  request: Request,
  immutable: boolean,
  cache: CompressedAssetCache,
): Promise<Response | null> => {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;

    const fileType = fileTypeFor(path);
    const canCompress = fileType.compressible && info.size >= MIN_COMPRESS_BYTES;
    const encoding = canCompress ? negotiateStaticEncoding(request.headers.get('accept-encoding')) : null;
    const etag = etagFor(info.size, info.mtimeMs, encoding);

    const headers = new Headers({
      'content-type': fileType.contentType,
      'cache-control': immutable ? STATIC_ASSET_CACHE_CONTROL : 'no-cache',
      etag,
      'last-modified': info.mtime.toUTCString(),
    });
    if (canCompress) {
      headers.set('vary', 'Accept-Encoding');
    }
    if (encoding !== null) {
      headers.set('content-encoding', encoding);
    }

    if (isNotModified(request.headers, etag, info.mtimeMs)) {
      return new Response(null, { status: 304, headers });
    }

    if (encoding === null) {
      headers.set('content-length', String(info.size));
      if (request.method === 'HEAD') return new Response(null, { headers });
      return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>, { headers });
    }

    if (info.size <= MAX_CACHEABLE_FILE_BYTES) {
      const cacheKey = `${path}\0${info.mtimeMs}\0${info.size}\0${encoding}`;
      const compressed = await cache.getOrCompress(cacheKey, path, encoding);
      headers.set('content-length', String(compressed.byteLength));
      if (request.method === 'HEAD') return new Response(null, { headers });
      return new Response(compressed, { headers });
    }

    if (request.method === 'HEAD') return new Response(null, { headers });
    return new Response(createCompressedFileStream(path, info.size, encoding), { headers });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

export interface StaticWebOptions {
  distDir: string;
}

// The Node target shares one origin between the gateway and dashboard. API
// prefixes always reach Hono, including its 404s; only non-API GET/HEAD
// requests are candidates for a static asset or SPA history fallback.
export const createNodeFetchHandler = (gatewayFetch: FetchHandler, options: StaticWebOptions): FetchHandler => {
  const root = resolve(options.distDir);
  const cache = new CompressedAssetCache();

  return async (request, env, executionCtx) => {
    const url = new URL(request.url);
    if (isGatewayPath(url.pathname) || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return await gatewayFetch(request, env, executionCtx);
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Malformed URL path', { status: 400, headers: { 'cache-control': 'no-store' } });
    }
    const requestedPath = resolve(root, `.${pathname}`);
    const relativePath = relative(root, requestedPath);
    if (
      relativePath === '..'
      || relativePath.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
      || isAbsolute(relativePath)
      || isBlockedMetadataPath(relativePath)
    ) {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    }

    const isStaticAsset = isStaticAssetRelativePath(relativePath);
    const asset = await responseFromFile(requestedPath, request, isStaticAsset, cache);
    if (asset) return asset;
    if (isStaticAsset || isStaticAssetPath(pathname)) {
      return new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } });
    }

    const index = await responseFromFile(resolve(root, 'index.html'), request, false, cache);
    return index ?? new Response('Dashboard assets are unavailable; run pnpm run build:web before starting the Node target.', { status: 503 });
  };
};

export const nodeWebDistDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.FLOWAY_WEB_DIST_DIR ?? defaultNodeWebDistDir();
