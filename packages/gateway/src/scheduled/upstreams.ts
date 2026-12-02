import { createPerRequestFetcher } from '../dial/per-request.ts';
import { createUpstreamRuntimeRepo, getRepo } from '../repo/index.ts';
import { hasLocationIndependentEgress } from '../repo/proxy-fallback-list.ts';
import { upstreamPluginsByKind } from '../upstreams/plugins.ts';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const runUpstreamScheduledTasks = async (
  runtimeLocation: string | null,
  plugins: Readonly<Record<UpstreamKind, UpstreamPlugin>> = upstreamPluginsByKind,
): Promise<void> => {
  const repo = getRepo();
  const runtimeRepo = createUpstreamRuntimeRepo(repo);
  const upstreams = await repo.upstreams.list();
  const failures: Error[] = [];
  await Promise.all(upstreams.map(async record => {
    try {
      const plugin = plugins[record.kind];
      await plugin.runScheduledTask?.(record, {
        fetcher: async fresh => {
          if (runtimeLocation === null && !hasLocationIndependentEgress(fresh.proxyFallbackList)) return null;
          return (await createPerRequestFetcher(runtimeLocation, [fresh]))(fresh.id);
        },
        repo: runtimeRepo,
      });
    } catch (cause) {
      failures.push(new Error(`Scheduled upstream task failed for ${record.id}`, { cause }));
    }
  }));
  if (failures.length > 0) throw new AggregateError(failures, 'Upstream scheduled tasks failed');
};
