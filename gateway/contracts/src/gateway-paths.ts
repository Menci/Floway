// Single TypeScript source of truth for every path prefix and exact path owned
// by the gateway. Consumed by:
//   - Vite dev server proxy (`web/app/vite.config.ts`)
//   - Node self-hosted SPA/gateway router (`platforms/node/src/static-web.ts`)
//   - Coverage parity tests against `PUBLIC_DATA_PLANE_ROUTES` and
//     `wrangler.example.jsonc` (`assets.run_worker_first`).

export const GATEWAY_PATH_PREFIXES = [
  '/api/',
  '/auth/',
  '/v1/',
  '/v2/',
  '/v1beta/',
  '/jina/',
  '/voyage/',
  '/azure-api.codex/',
] as const;

export const GATEWAY_EXACT_PATHS = [
  '/api',
  '/auth',
  '/favicon.ico',
  '/v1',
  '/v2',
  '/v1beta',
  '/jina',
  '/voyage',
  '/azure-api.codex',
  '/alpha/search',
  '/completions',
  '/chat/completions',
  '/responses',
  '/responses/compact',
  '/responses/input_tokens',
  '/messages',
  '/messages/count_tokens',
  '/embeddings',
  '/models',
  '/images/generations',
  '/images/edits',
  '/audio/speech',
] as const;

const GATEWAY_EXACT_PATH_SET: ReadonlySet<string> = new Set(GATEWAY_EXACT_PATHS);

export const isGatewayPath = (pathname: string): boolean =>
  GATEWAY_EXACT_PATH_SET.has(pathname)
  || GATEWAY_PATH_PREFIXES.some(prefix => pathname.startsWith(prefix));

// Vite's `server.proxy` matches each entry as a prefix when it does not start
// with `^`, so `/responses` covers `/responses/compact` and
// `/responses/input_tokens`, and `/messages` covers `/messages/count_tokens`.
export const VITE_PROXIED_GATEWAY_PATHS = [
  '/api',
  '/auth',
  '/favicon.ico',
  '/v1',
  '/v2',
  '/v1beta',
  '/jina',
  '/voyage',
  '/azure-api.codex',
  '/alpha/search',
  '/completions',
  '/chat/completions',
  '/responses',
  '/messages',
  '/embeddings',
  '/models',
  '/images/generations',
  '/images/edits',
  '/audio/speech',
] as const;
