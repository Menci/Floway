import { getPluginManager } from '@floway-dev/gateway-plugins';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

const RECONCILE_ONLY_EXACT_PATHS = new Set([
  '/api/health',
  '/favicon.ico',
  '/api/site-settings',
  '/api/runtime-info',
  '/api/plugins',
]);

const UPSTREAM_ACTION_PATH_PATTERN = /^\/api\/upstreams\/([^/]+)\/.+$/;

// Reconciles active plugins against D1 and lazily activates only the plugins
// needed by the current Workers request so cold starts stay within the 128 MiB
// isolate memory budget.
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
  ) {
    await getPluginManager().syncActivePlugins(repo, fileStore, { reconcileOnly: true });
    return;
  }

  if (pathname === '/api/upstreams/blueprint') {
    const kind = url.searchParams.get('kind');
    await getPluginManager().syncActivePlugins(
      repo,
      fileStore,
      kind ? { requiredKinds: [kind] } : { reconcileOnly: true },
    );
    return;
  }

  const actionMatch = UPSTREAM_ACTION_PATH_PATTERN.exec(pathname);
  if (actionMatch !== null && !pathname.endsWith('/list-models')) {
    let kind: string;
    try {
      kind = decodeURIComponent(actionMatch[1]!);
    } catch {
      await getPluginManager().syncActivePlugins(repo, fileStore, { reconcileOnly: true });
      return;
    }
    await getPluginManager().syncActivePlugins(repo, fileStore, { requiredKinds: [kind] });
    return;
  }

  await getPluginManager().syncActivePlugins(repo, fileStore);
};
