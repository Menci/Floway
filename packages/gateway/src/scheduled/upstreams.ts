import { getUpstreamPlugin } from '../data-plane/upstreams/registry.ts';
import { createPerRequestFetcher } from '../dial/per-request.ts';
import { createUpstreamRuntimeRepo, getRepo } from '../repo/index.ts';
import { hasLocationIndependentEgress } from '../repo/proxy-fallback-list.ts';

export const runUpstreamScheduledTasks = async (runtimeLocation: string | null): Promise<void> => {
  const repo = getRepo();
  const runtimeRepo = createUpstreamRuntimeRepo(repo);
  const upstreams = await repo.upstreams.list();
  const failures: Error[] = [];
  await Promise.all(upstreams.map(async record => {
    const runScheduledTask = getUpstreamPlugin(record.kind).runScheduledTask;
    if (runScheduledTask === undefined || !record.enabled || !record.usageRefreshIntervalMinutes) return;
    try {
      await runScheduledTask(record, {
        fetcher: async fresh => {
          if (runtimeLocation === null && !hasLocationIndependentEgress(fresh.proxyFallbackList)) return null;
          return (await createPerRequestFetcher(runtimeLocation, [fresh], repo))(fresh.id);
        },
        repo: runtimeRepo,
      });
    } catch (cause) {
      failures.push(new Error(`Scheduled upstream task failed for ${record.id}`, { cause }));
    }
  }));
  if (failures.length > 0) throw new AggregateError(failures, 'Upstream scheduled tasks failed');
};
