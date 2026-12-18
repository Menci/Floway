import { getPluginManager } from '@floway-dev/gateway-plugins';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

const RECONCILE_ONLY_EXACT_PATHS = new Set([
  '/api/health',
  '/favicon.ico',
  '/api/site-settings',
  '/api/runtime-info',
  '/api/plugins',
  '/api/keys',
]);

const UPSTREAM_ACTION_PATH_PATTERN = /^\/api\/upstreams\/([^/]+)\/.+$/;

// Reconciles active plugins against D1 and leases only the plugins needed by
// the request path (reconcile-only on non-upstream routes, single-kind on
// blueprint/action routes, and configured upstream kinds otherwise) to stay
// within the 128 MB Workers per-isolate memory limit.
// https://developers.cloudflare.com/workers/platform/limits/#memory
export const syncCloudflarePluginsForRequest = async <T>(
  req: Request,
  repo: Repo,
  fileStore: FileStore,
  run: () => Promise<T> | T,
): Promise<T> => {
  const url = new URL(req.url);
  const { pathname } = url;
  const resolveBindings = () => ({ repo, fileStore });
  const runAsync = async (): Promise<T> => await run();

  if (
    RECONCILE_ONLY_EXACT_PATHS.has(pathname)
    || pathname.startsWith('/auth/')
    || pathname.startsWith('/api/plugins/')
    || pathname.startsWith('/api/keys/')
    || (req.method === 'POST' && (pathname === '/api/upstreams' || pathname === '/api/import'))
  ) {
    return await getPluginManager().withPluginLease({}, resolveBindings, runAsync);
  }

  if (pathname === '/api/upstreams/blueprint') {
    const kind = url.searchParams.get('kind');
    return await getPluginManager().withPluginLease(
      kind ? { upstreams: [kind] } : {},
      resolveBindings,
      runAsync,
    );
  }

  const actionMatch = UPSTREAM_ACTION_PATH_PATTERN.exec(pathname);
  if (actionMatch !== null && !pathname.endsWith('/list-models')) {
    let kind: string;
    try {
      kind = decodeURIComponent(actionMatch[1]!);
    } catch {
      return await getPluginManager().withPluginLease({}, resolveBindings, runAsync);
    }
    return await getPluginManager().withPluginLease({ upstreams: [kind] }, resolveBindings, runAsync);
  }

  return await getPluginManager().withPluginLease(undefined, resolveBindings, runAsync);
};
