import type { AssetsFetcher } from './plugin-sdk-assets.ts';
import { isGatewayPath } from '@floway-dev/gateway-contracts';

// Cloudflare Workers Static Assets treats root `_headers` and `_redirects` as
// deployment metadata and never serves them publicly; return 404 here to match
// `platforms/node/src/static-web.ts` instead of falling back to the SPA shell.
// https://developers.cloudflare.com/workers/static-assets/headers/
// https://developers.cloudflare.com/workers/static-assets/redirects/
const BLOCKED_METADATA_PATHS = new Set(['/_headers', '/_redirects']);

const normalizePathname = (decoded: string): string | null => {
  const segments: string[] = [];
  for (const segment of decoded.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
};

const notFoundNoStore = (): Response =>
  new Response('Not found', {
    status: 404,
    headers: { 'cache-control': 'no-store' },
  });

// Handles GET/HEAD requests that missed Workers Static Assets
// (`not_found_handling: "none"`) and do not belong to the gateway:
//   - Missing hashed assets under `/assets/*`, blocked metadata files, and
//     traversal paths return 404 with `Cache-Control: no-store` so neither
//     browsers nor reverse proxies can cache SPA HTML at an asset URL.
//   - Unmatched SPA routes fetch the document from `env.ASSETS` at `/`
//     (rather than `/index.html`, which `html_handling: "auto-trailing-slash"`
//     redirects with 307 to `/`).
// Returns `null` when the request belongs to the gateway.
export const serveCloudflareSpaFallback = async (
  request: Request,
  assets: AssetsFetcher | undefined,
): Promise<Response | null> => {
  const url = new URL(request.url);
  if (isGatewayPath(url.pathname) || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Malformed URL path', {
      status: 400,
      headers: { 'cache-control': 'no-store' },
    });
  }

  const normalized = normalizePathname(decoded);
  if (normalized === null) return notFoundNoStore();
  if (isGatewayPath(normalized)) return null;
  if (
    normalized === '/assets'
    || normalized.startsWith('/assets/')
    || BLOCKED_METADATA_PATHS.has(normalized.toLowerCase())
  ) {
    return notFoundNoStore();
  }

  if (assets === undefined) {
    return new Response(
      'Dashboard assets are unavailable; configure the ASSETS binding in wrangler.jsonc.',
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }

  return await assets.fetch(new Request(new URL('/', url), {
    method: request.method,
    headers: request.headers,
  }));
};
