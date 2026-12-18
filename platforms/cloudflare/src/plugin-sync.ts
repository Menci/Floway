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

// Reconciles active plugins against D1 and narrows activation by request path
// (reconcile-only on non-upstream routes, single-kind on blueprint/action
// routes, and configured upstream kinds otherwise) to stay within the 128 MB
// Workers per-isolate memory limit.
// https://developers.cloudflare.com/workers/platform/limits/#memory
export const syncCloudflarePluginsForRequest = async (
  req: Request,
  repo: Pick<Repo, 'plugins' | 'upstreams'>,
  fileStore: FileStore,
): Promise<void> => {
  const url = new URL(req.url);
  const { pathname } = url;

  if (
    RECONCILE_ONLY_EXACT_PATHS.has(pathname)
    || pathname.startsWith('/auth/')
    || pathname.startsWith('/api/plugins/')
    || pathname.startsWith('/api/keys/')
    || (req.method === 'POST' && (pathname === '/api/upstreams' || pathname === '/api/import'))
  ) {
    await getPluginManager().reconcileActivePlugins(repo);
    return;
  }

  if (pathname === '/api/upstreams/blueprint') {
    const kind = url.searchParams.get('kind');
    if (kind) {
      await getPluginManager().syncActivePlugins(repo, fileStore, { requiredKinds: [kind] });
    } else {
      await getPluginManager().reconcileActivePlugins(repo);
    }
    return;
  }

  const actionMatch = UPSTREAM_ACTION_PATH_PATTERN.exec(pathname);
  if (actionMatch !== null && !pathname.endsWith('/list-models')) {
    let kind: string;
    try {
      kind = decodeURIComponent(actionMatch[1]!);
    } catch {
      await getPluginManager().reconcileActivePlugins(repo);
      return;
    }
    await getPluginManager().syncActivePlugins(repo, fileStore, { requiredKinds: [kind] });
    return;
  }

  await getPluginManager().syncActivePlugins(repo, fileStore);
};
