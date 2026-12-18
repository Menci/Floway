import { createPerRequestFetcher } from '@floway-dev/gateway-dial';
import { getRepo } from '@floway-dev/gateway-repo';
import { createUpstreamRuntimeRepo, upstreamRegistry, type UpstreamRecord } from '@floway-dev/upstream';

const getUpstreamRegistration = (kind: UpstreamRecord['kind']) => upstreamRegistry.get(kind);

export const runUpstreamScheduledTasks = async (runtimeLocation: string | null): Promise<void> => {
  const repo = getRepo();
  const runtimeRepo = createUpstreamRuntimeRepo(repo);
  const upstreams = await repo.upstreams.list();
  const failures: Error[] = [];
  await Promise.all(upstreams.map(async record => {
    if (!upstreamRegistry.has(record.kind)) return;
    const runScheduledTask = getUpstreamRegistration(record.kind).runScheduledTask;
    if (runScheduledTask === undefined || !record.enabled || !record.usageRefreshIntervalMinutes) return;
    try {
      await runScheduledTask(record, {
        fetcher: async fresh => (await createPerRequestFetcher(runtimeLocation, [fresh], repo))(fresh.id),
        repo: runtimeRepo,
      });
    } catch (cause) {
      failures.push(new Error(`Scheduled upstream task failed for ${record.id}`, { cause }));
    }
  }));
  if (failures.length > 0) throw new AggregateError(failures, 'Upstream scheduled tasks failed');
};
